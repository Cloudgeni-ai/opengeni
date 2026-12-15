import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertSandboxBackendNotRetired,
  assertUpgradeWorkloadsSandboxBackendNotRetired,
} from "@opengeni/config";
import { helmTemplate, parseManifests } from "./live-render";

// OpenSandbox was removed. A release that still selects it must fail the
// render, so `helm upgrade` stops before any hook or resource change and the
// running release keeps working until its backend is switched.

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");

async function render(values: Record<string, unknown>) {
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn([helm, "template", "guard-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

describe("retired OpenSandbox backend", () => {
  for (const [name, values, where] of [
    [
      "config",
      { config: { OPENGENI_SANDBOX_BACKEND: "opensandbox" }, secret: { create: true } },
      "config",
    ],
    [
      "the chart-made Secret",
      {
        secret: {
          create: true,
          stringData: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        },
      },
      "secret.stringData",
    ],
    [
      "worker extraEnv, in any case and spacing",
      {
        worker: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: " OpenSandbox " }],
        },
      },
      "worker.extraEnv",
    ],
    [
      "API extraEnv",
      {
        api: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "opensandbox" }],
        },
      },
      "api.extraEnv",
    ],
  ] as const) {
    test.skipIf(!helm)(`a release selecting it through ${name} fails with the switch`, async () => {
      const { code, out, err } = await render(values);
      expect(code).not.toBe(0);
      expect(out).toBe("");
      expect(err).toContain(where);
      expect(err).toContain("OpenSandbox was removed in this version of Opengeni");
      expect(err).toContain("compute");
      expect(err).toContain("/dev/kvm");
      expect(err).toContain("selfhosted (Connected Machines)");
      expect(err).toContain("release notes");
    });
  }

  // The render must refuse exactly the values the application refuses at
  // startup (ECMAScript trim and lower case), through each chart-owned path.
  test.skipIf(!helm)("the render normalizes values as startup does", async () => {
    const corpus = [
      "opensandbox",
      " OpenSandbox ",
      "\n OpenSandbox \n",
      "\ufeffOpenSandbox",
      "\ufeff opensandbox\ufeff",
      "\u00a0opensandbox\u2003",
      "\u2028opensandbox\u2029",
      "open sandbox",
      "compute",
    ];
    for (const value of corpus) {
      let refused = false;
      try {
        assertSandboxBackendNotRetired(value);
      } catch {
        refused = true;
      }
      for (const [path, values] of [
        [
          "chart-made Secret",
          {
            secret: { create: true, stringData: { OPENGENI_SANDBOX_BACKEND: value } },
          },
        ],
        [
          "secretKeyRef to the chart-made Secret",
          {
            api: { enabled: false },
            secret: { create: true, stringData: { OPENGENI_SANDBOX_BACKEND: "compute", B: value } },
            worker: {
              extraEnv: [
                {
                  name: "OPENGENI_SANDBOX_BACKEND",
                  valueFrom: { secretKeyRef: { name: "guard-test-opengeni-runtime", key: "B" } },
                },
              ],
            },
          },
        ],
        ["config", { config: { OPENGENI_SANDBOX_BACKEND: value }, secret: { create: true } }],
        [
          "worker extraEnv",
          { worker: { extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value }] } },
        ],
      ] as const) {
        const { code } = await render({
          config: { OPENGENI_SANDBOX_BACKEND: "compute" },
          ...values,
        } as Record<string, unknown>);
        expect({ value, path, refused: code !== 0 }).toEqual({ value, path, refused });
      }
    }
  });

  test.skipIf(!helm)("a live runtime Secret that selects it fails the upgrade", async () => {
    const values = ["--set", "secret.create=false", "--set", "secret.existingSecret=my-runtime"];
    const backend = (value: string) => ({
      objects: { "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: value } },
    });
    const refused = await helmTemplate(values, backend("opensandbox\n"));
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("Secret my-runtime key OPENGENI_SANDBOX_BACKEND=opensandbox");
    expect(refused.stderr).toContain("OpenSandbox was removed in this version of Opengeni");
    const switched = await helmTemplate(values, backend("compute"));
    expect({ code: switched.exitCode, err: switched.stderr }).toEqual({
      code: 0,
      err: "",
    });
  });

  test.skipIf(!helm)("the effective value wins: a switched Secret shadows config", async () => {
    // envFrom lists the runtime Secret after the ConfigMap, so its key wins.
    const live = await helmTemplate(["--set", "config.OPENGENI_SANDBOX_BACKEND=opensandbox"], {
      objects: {
        "Secret/opengeni-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" },
      },
    });
    expect({ code: live.exitCode, err: live.stderr }).toEqual({
      code: 0,
      err: "",
    });
    const made = await render({
      config: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
      secret: {
        create: true,
        stringData: { OPENGENI_SANDBOX_BACKEND: "selfhosted" },
      },
      catalogImport: { enabled: false },
    });
    expect({ code: made.code, err: made.err }).toEqual({ code: 0, err: "" });
  });

  test.skipIf(!helm)(
    "an extraEnv literal shadows both envFrom sources for its workload",
    async () => {
      const { code, err } = await render({
        config: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        catalogImport: { enabled: false },
        migrations: { enabled: false },
        api: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }],
        },
        worker: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }],
        },
      });
      expect({ code, err }).toEqual({ code: 0, err: "" });
      // The migration hook still reads config, and runs before the pods change.
      const migrating = await render({
        config: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        secret: { create: true },
        catalogImport: { enabled: false },
        api: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }],
        },
        worker: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }],
        },
      });
      expect(migrating.code).not.toBe(0);
      expect(migrating.err).toContain("config.OPENGENI_SANDBOX_BACKEND=opensandbox");
      // A workload without the override still gets config, so the upgrade stops.
      const partial = await render({
        config: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        secret: { create: true },
        catalogImport: { enabled: false },
        api: {
          extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }],
        },
      });
      expect(partial.code).not.toBe(0);
      expect(partial.err).toContain("config.OPENGENI_SANDBOX_BACKEND=opensandbox");
    },
  );

  for (const [kind, field] of [
    ["ConfigMap", "configMapKeyRef"],
    ["Secret", "secretKeyRef"],
  ] as const) {
    test.skipIf(!helm)(`an extraEnv ${field} is resolved`, async () => {
      const values = [
        "--set-json",
        `worker.extraEnv=${JSON.stringify([
          {
            name: "OPENGENI_SANDBOX_BACKEND",
            valueFrom: {
              [field]: { name: "backend", key: "value", optional: true },
            },
          },
        ])}`,
      ];
      const refused = await helmTemplate(values, {
        objects: { [`${kind}/backend`]: { value: "opensandbox" } },
      });
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain(
        `worker.extraEnv OPENGENI_SANDBOX_BACKEND (${kind} backend key value)=opensandbox`,
      );
      const switched = await helmTemplate(values, {
        objects: { [`${kind}/backend`]: { value: "compute" } },
      });
      expect({ code: switched.exitCode, err: switched.stderr }).toEqual({
        code: 0,
        err: "",
      });
      // A missing optional key falls through to the envFrom sources.
      const missing = await helmTemplate(
        [...values, "--set", "config.OPENGENI_SANDBOX_BACKEND=opensandbox"],
        {
          objects: {
            [`${kind}/backend`]: { other: "x" },
            "Secret/opengeni-runtime": { other: "x" },
          },
        },
      );
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr).toContain("config.OPENGENI_SANDBOX_BACKEND=opensandbox");
      // An object the render can't read may hold the value that wins, so the
      // render leaves it to the in-cluster check instead of refusing.
      const unreadable = await helmTemplate(
        [
          ...values,
          "--set",
          "config.OPENGENI_SANDBOX_BACKEND=opensandbox",
          "--set",
          "migrations.enabled=false",
          "--set",
          "catalogImport.enabled=false",
          "--set-json",
          `api.extraEnv=${JSON.stringify([{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }])}`,
        ],
        { objects: { "Secret/opengeni-runtime": { other: "x" } } },
      );
      expect({ code: unreadable.exitCode, err: unreadable.stderr }).toEqual({ code: 0, err: "" });
    });
  }

  // The chart's own ConfigMap and Secret are read from the values being
  // applied: a live lookup would return their pre-upgrade copies.
  for (const [kind, field, ref, switchedValues, refusedValues] of [
    [
      "ConfigMap",
      "configMapKeyRef",
      "t-opengeni-config",
      ["--set", "config.OPENGENI_SANDBOX_BACKEND=compute"],
      ["--set", "config.OPENGENI_SANDBOX_BACKEND=opensandbox"],
    ],
    [
      "Secret",
      "secretKeyRef",
      "t-opengeni-runtime",
      [
        "--set",
        "secret.create=true",
        "--set",
        "secret.stringData.OPENGENI_SANDBOX_BACKEND=compute",
      ],
      [
        "--set",
        "secret.create=true",
        "--set",
        "secret.stringData.OPENGENI_SANDBOX_BACKEND=opensandbox",
      ],
    ],
  ] as const) {
    test.skipIf(!helm)(
      `an extraEnv ${field} to the chart's own ${kind} uses the new value`,
      async () => {
        const extraEnv = [
          "--set-json",
          `worker.extraEnv=${JSON.stringify([
            {
              name: "OPENGENI_SANDBOX_BACKEND",
              valueFrom: {
                [field]: { name: ref, key: "OPENGENI_SANDBOX_BACKEND" },
              },
            },
          ])}`,
          "--set",
          "catalogImport.enabled=false",
          "--set",
          "migrations.enabled=false",
          // The API reads compute directly and the hooks are off, so only the
          // worker's reference decides.
          "--set-json",
          `api.extraEnv=${JSON.stringify([{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }])}`,
        ];
        const switched = await helmTemplate([...extraEnv, ...switchedValues], {
          objects: {
            [`${kind}/${ref}`]: { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
          },
        });
        expect({ code: switched.exitCode, err: switched.stderr }).toEqual({
          code: 0,
          err: "",
        });
        const refused = await helmTemplate([...extraEnv, ...refusedValues], {
          objects: {
            [`${kind}/${ref}`]: { OPENGENI_SANDBOX_BACKEND: "compute" },
          },
        });
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toContain(
          `(${kind} ${ref} key OPENGENI_SANDBOX_BACKEND)=opensandbox`,
        );
      },
    );
  }

  test.skipIf(!helm)("a separate migration Secret is checked for the migration hook", async () => {
    const values = [
      "--set",
      "config.OPENGENI_SANDBOX_BACKEND=compute",
      "--set",
      "migrations.secret.existingSecret=opengeni-migrations",
    ];
    const live = (value: string) => ({
      objects: {
        "Secret/opengeni-migrations": { OPENGENI_SANDBOX_BACKEND: value },
      },
    });
    const refused = await helmTemplate(values, live("opensandbox"));
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain(
      "Secret opengeni-migrations key OPENGENI_SANDBOX_BACKEND=opensandbox",
    );
    const switched = await helmTemplate(values, live("compute"));
    expect({ code: switched.exitCode, err: switched.stderr }).toEqual({
      code: 0,
      err: "",
    });
    const off = await helmTemplate(
      [...values, "--set", "migrations.enabled=false"],
      live("opensandbox"),
    );
    expect({ code: off.exitCode, err: off.stderr }).toEqual({
      code: 0,
      err: "",
    });
  });

  test.skipIf(!helm)("a disabled workload does not block the upgrade", async () => {
    const worker = [{ name: "OPENGENI_SANDBOX_BACKEND", value: "opensandbox" }];
    const disabled = await render({
      config: { OPENGENI_SANDBOX_BACKEND: "compute" },
      worker: { enabled: false, extraEnv: worker },
    });
    expect({ code: disabled.code, err: disabled.err }).toEqual({
      code: 0,
      err: "",
    });
    const api = await render({
      config: { OPENGENI_SANDBOX_BACKEND: "compute" },
      api: { enabled: false, extraEnv: worker },
    });
    expect({ code: api.code, err: api.err }).toEqual({ code: 0, err: "" });
    const enabled = await render({
      config: { OPENGENI_SANDBOX_BACKEND: "compute" },
      worker: { extraEnv: worker },
    });
    expect(enabled.code).not.toBe(0);
    expect(enabled.err).toContain("worker.extraEnv");
  });

  test.skipIf(!helm)("other backends and leftover OpenSandbox values still render", async () => {
    for (const backend of ["compute", "selfhosted", "modal", "none"]) {
      const { code, err } = await render({
        config: { OPENGENI_SANDBOX_BACKEND: backend },
        // Values an older release set for its OpenSandbox inventory are ignored.
        opensandbox: {
          kubernetesInventory: { enabled: true, namespace: "opensandbox" },
        },
      });
      expect({ backend, code, err }).toEqual({ backend, code: 0, err: "" });
    }
  });

  // A render without cluster access (helm template, GitOps) can't read live
  // Secrets, so the guard above can't see them. The pre-upgrade migration Job
  // carries each enabled workload's backend reference and refuses to migrate
  // while any still selects OpenSandbox. Resolve its env the way Kubernetes
  // does, against the hook snapshots and the live external objects, and run
  // the real check.
  describe("offline renders: the migration hook checks every enabled workload", () => {
    type Manifest = {
      kind: string;
      metadata: { name: string };
      data?: Record<string, string>;
      stringData?: Record<string, string>;
      spec?: {
        template: {
          spec: { containers: { command?: string[]; env?: EnvVar[] }[] };
        };
      };
    };
    type Ref = { name: string; key: string; optional?: boolean };
    type EnvVar = {
      name: string;
      value?: string;
      valueFrom?: { configMapKeyRef?: Ref; secretKeyRef?: Ref };
    };

    async function hookJob(
      values: string[],
      live: Record<string, Record<string, string>>,
      suffix: string,
    ) {
      const rendered = await helmTemplate(["--is-upgrade", ...values]);
      expect({ code: rendered.exitCode, err: rendered.stderr }).toEqual({
        code: 0,
        err: "",
      });
      const manifests = parseManifests<Manifest>(rendered.stdout);
      const objects = new Map<string, Record<string, string>>(Object.entries(live));
      for (const manifest of manifests) {
        if (manifest.kind === "ConfigMap" || manifest.kind === "Secret")
          objects.set(`${manifest.kind}/${manifest.metadata.name}`, {
            ...manifest.data,
            ...manifest.stringData,
          });
      }
      const jobs = manifests.filter((item) => item.kind === "Job");
      const job = jobs.find((item) => item.metadata.name.endsWith(suffix));
      expect(job).toBeDefined();
      const env: Record<string, string> = {};
      for (const variable of job?.spec?.template.spec.containers[0]?.env ?? []) {
        if (!variable.name.startsWith("OPENGENI_UPGRADE_CHECK_")) continue;
        if (variable.value !== undefined) {
          env[variable.name] = variable.value;
          continue;
        }
        const configMap = variable.valueFrom?.configMapKeyRef;
        const secret = variable.valueFrom?.secretKeyRef;
        const ref = configMap ?? secret!;
        expect(ref.optional).toBe(true);
        const value = objects.get(`${configMap ? "ConfigMap" : "Secret"}/${ref.name}`)?.[ref.key];
        if (value !== undefined) env[variable.name] = value;
      }
      return {
        env,
        jobs,
        command: job?.spec?.template.spec.containers[0]?.command ?? [],
      };
    }

    async function hookCheck(values: string[], live: Record<string, Record<string, string>>) {
      const { env } = await hookJob(values, live, "-migrate");
      return () => assertUpgradeWorkloadsSandboxBackendNotRetired(env);
    }

    // Without the migration Job, a standalone hook runs the same check with
    // the image's Bun. Run its real script and require the same answer as the
    // TS check.
    async function scriptCheck(script: string, env: Record<string, string>) {
      // Kubernetes would expand $(NAME) in the command before Bun runs it.
      expect(script).not.toContain("$(");
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      let tsError = "";
      try {
        assertUpgradeWorkloadsSandboxBackendNotRetired(env);
      } catch (error) {
        tsError = (error as Error).message;
      }
      expect({ env, refused: code !== 0 }).toEqual({ env, refused: tsError !== "" });
      return { code, err };
    }

    async function standaloneCheck(values: string[], live: Record<string, Record<string, string>>) {
      const { env, command } = await hookJob(values, live, "-sandbox-backend-check");
      expect(command.slice(0, 2)).toEqual(["bun", "-e"]);
      return scriptCheck(command[2]!, env);
    }

    test("the hook script and the TS check agree on every value", async () => {
      const script = await readFile(
        resolve(chart, "files/retired-sandbox-backend-check.js"),
        "utf8",
      );
      const values = [
        "opensandbox",
        "OpenSandbox",
        " opensandbox ",
        "\n OpenSandbox \n",
        "\r\n\topensandbox\r\n",
        "\u00a0opensandbox\u2003",
        "\ufeffopensandbox",
        "open sandbox",
        "open\nsandbox",
        "compute",
        "selfhosted",
        "",
        " ",
        "$(RUNTIME_BACKEND)",
      ];
      for (const value of values) {
        for (const env of [
          {
            OPENGENI_UPGRADE_CHECK_WORKLOADS: "worker",
            OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_WORKER: value,
          },
          {
            OPENGENI_UPGRADE_CHECK_WORKLOADS: "api,worker",
            OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET: value,
          },
          {
            OPENGENI_UPGRADE_CHECK_WORKLOADS: " api , worker ",
            OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG: value,
            OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET: "compute",
          },
        ]) {
          await scriptCheck(script, env);
        }
      }
      // A leading blank line doesn't hide the backend.
      const blank = await scriptCheck(script, {
        OPENGENI_UPGRADE_CHECK_WORKLOADS: "worker",
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_WORKER: "\n OpenSandbox \n",
      });
      expect(blank.code).not.toBe(0);
      expect(blank.err).toContain(
        "The worker would start with OPENGENI_SANDBOX_BACKEND=opensandbox",
      );
      expect(await scriptCheck(script, {})).toEqual({ code: 0, err: "" });
    });

    test.skipIf(!helm)("the standalone hook is placed like the workload it checks", async () => {
      const placement = {
        nodeSelector: { pool: "opengeni" },
        tolerations: [
          { key: "dedicated", operator: "Equal", value: "opengeni", effect: "NoSchedule" },
        ],
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                { matchExpressions: [{ key: "zone", operator: "In", values: ["a"] }] },
              ],
            },
          },
          podAntiAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: [
              {
                labelSelector: { matchLabels: { app: "x" } },
                topologyKey: "kubernetes.io/hostname",
              },
            ],
          },
        },
      };
      for (const [workload, values] of [
        ["worker", ["--set", "api.enabled=false"]],
        ["api", ["--set", "migrations.enabled=false", "--set", "worker.enabled=false"]],
      ] as const) {
        const rendered = await helmTemplate([
          "--is-upgrade",
          ...offline,
          ...values,
          "--set-json",
          `${workload}.nodeSelector=${JSON.stringify(placement.nodeSelector)}`,
          "--set-json",
          `${workload}.tolerations=${JSON.stringify(placement.tolerations)}`,
          "--set-json",
          `${workload}.affinity=${JSON.stringify(placement.affinity)}`,
        ]);
        expect({ code: rendered.exitCode, err: rendered.stderr }).toEqual({ code: 0, err: "" });
        const job = parseManifests<{
          kind: string;
          metadata: { name: string };
          spec: { template: { spec: Record<string, unknown> } };
        }>(rendered.stdout).find(
          (item) => item.kind === "Job" && item.metadata.name.endsWith("-sandbox-backend-check"),
        );
        const pod = job?.spec.template.spec ?? {};
        expect({
          workload,
          nodeSelector: pod.nodeSelector,
          tolerations: pod.tolerations,
          affinity: pod.affinity,
        }).toEqual({
          workload,
          nodeSelector: placement.nodeSelector,
          tolerations: placement.tolerations,
          affinity: { nodeAffinity: placement.affinity.nodeAffinity },
        });
      }
    });

    const offline = ["--set", "config.OPENGENI_SANDBOX_BACKEND=compute"];
    const secretRef = (workload: "api" | "worker", name: string) => [
      "--set-json",
      `${workload}.extraEnv=${JSON.stringify([
        {
          name: "OPENGENI_SANDBOX_BACKEND",
          valueFrom: {
            secretKeyRef: { name, key: "OPENGENI_SANDBOX_BACKEND" },
          },
        },
      ])}`,
    ];

    test.skipIf(!helm)("an unswitched existing runtime Secret", async () => {
      const values = [...offline, "--set", "secret.existingSecret=my-runtime"];
      const unswitched = await hookCheck(values, {
        "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
      });
      expect(unswitched).toThrow("The api would start with OPENGENI_SANDBOX_BACKEND=opensandbox");
      const switched = await hookCheck(values, {
        "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" },
      });
      expect(switched).not.toThrow();
    });

    test.skipIf(!helm)("an API extraEnv secretKeyRef the render can't read", async () => {
      const values = [...offline, ...secretRef("api", "api-backend")];
      expect(
        await hookCheck(values, {
          "Secret/api-backend": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        }),
      ).toThrow("The api would start with");
      expect(
        await hookCheck(values, {
          "Secret/api-backend": { OPENGENI_SANDBOX_BACKEND: "compute" },
        }),
      ).not.toThrow();
    });

    test.skipIf(!helm)(
      "a separate migration Secret doesn't mask the worker's runtime Secret",
      async () => {
        const values = [
          ...offline,
          "--set",
          "secret.existingSecret=my-runtime",
          "--set",
          "migrations.secret.existingSecret=my-migrations",
        ];
        const check = await hookCheck(values, {
          "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
          "Secret/my-migrations": { OPENGENI_SANDBOX_BACKEND: "compute" },
        });
        expect(check).toThrow("would start with OPENGENI_SANDBOX_BACKEND=opensandbox");
      },
    );

    test.skipIf(!helm)(
      "a ref to the chart's own ConfigMap reads this upgrade's values",
      async () => {
        // The live ConfigMap still holds the previous value while pre-upgrade hooks run.
        const ref = [
          "--set-json",
          `worker.extraEnv=${JSON.stringify([
            {
              name: "OPENGENI_SANDBOX_BACKEND",
              valueFrom: {
                configMapKeyRef: {
                  name: "t-opengeni-config",
                  key: "OPENGENI_SANDBOX_BACKEND",
                },
              },
            },
          ])}`,
        ];
        const check = await hookCheck([...offline, ...ref], {
          "ConfigMap/t-opengeni-config": {
            OPENGENI_SANDBOX_BACKEND: "opensandbox",
          },
        });
        expect(check).not.toThrow();
      },
    );

    test.skipIf(!helm)("a worker-only release without the migration hook", async () => {
      // The API (and with it the migration Job) runs in another release.
      const values = [
        ...offline,
        "--set",
        "api.enabled=false",
        "--set",
        "secret.existingSecret=my-runtime",
      ];
      const unswitched = await standaloneCheck(values, {
        "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
      });
      expect(unswitched.code).not.toBe(0);
      expect(unswitched.err).toContain(
        "The worker would start with OPENGENI_SANDBOX_BACKEND=opensandbox: OpenSandbox was removed",
      );
      expect(
        await standaloneCheck(values, {
          "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" },
        }),
      ).toEqual({ code: 0, err: "" });
      // A worker reference to the chart's own ConfigMap uses this render's
      // value: the live one still holds the previous release's.
      const own = await standaloneCheck(
        [
          ...values,
          "--set-json",
          `worker.extraEnv=${JSON.stringify([
            {
              name: "OPENGENI_SANDBOX_BACKEND",
              valueFrom: {
                configMapKeyRef: {
                  name: "t-opengeni-config",
                  key: "OPENGENI_SANDBOX_BACKEND",
                },
              },
            },
          ])}`,
        ],
        {
          "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
          "ConfigMap/t-opengeni-config": {
            OPENGENI_SANDBOX_BACKEND: "opensandbox",
          },
        },
      );
      expect(own).toEqual({ code: 0, err: "" });
      // And an external Secret that worker reference reads is checked live.
      const external = await standaloneCheck([...values, ...secretRef("worker", "w")], {
        "Secret/w": { OPENGENI_SANDBOX_BACKEND: " OpenSandbox\n" },
      });
      expect(external.code).not.toBe(0);
      expect(external.err).toContain("The worker would start with");
    });

    test.skipIf(!helm)("a Secret-only switch passes an offline render", async () => {
      // The switch instructions allow changing only the runtime Secret. Offline,
      // the stale ConfigMap value can't be judged against the unreadable
      // Secret, so the render passes and the hook decides with the live one.
      const values = [
        "--set",
        "config.OPENGENI_SANDBOX_BACKEND=opensandbox",
        "--set",
        "api.enabled=false",
        "--set",
        "secret.existingSecret=my-runtime",
      ];
      expect(
        await standaloneCheck(values, {
          "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" },
        }),
      ).toEqual({ code: 0, err: "" });
      const stale = await standaloneCheck(values, {
        "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
      });
      expect(stale.code).not.toBe(0);
      // A live Secret without the key leaves the ConfigMap's value in charge.
      const keyless = await standaloneCheck(values, { "Secret/my-runtime": { other: "x" } });
      expect(keyless.err).toContain("The worker would start with");
      // With cluster access the render itself reads the Secret.
      const live = await helmTemplate(values, {
        objects: { "Secret/my-runtime": { other: "x" } },
      });
      expect(live.exitCode).not.toBe(0);
      expect(live.stderr).toContain("config.OPENGENI_SANDBOX_BACKEND=opensandbox");
      const switched = await helmTemplate(values, {
        objects: { "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" } },
      });
      expect({ code: switched.exitCode, err: switched.stderr }).toEqual({ code: 0, err: "" });
    });

    test.skipIf(!helm)("the catalog import hook is checked without the API override", async () => {
      // It reads the ConfigMap and runtime Secret only, so an API override
      // doesn't switch it.
      const switched = JSON.stringify([{ name: "OPENGENI_SANDBOX_BACKEND", value: "compute" }]);
      const base = [
        ...offline,
        "--set",
        "secret.existingSecret=my-runtime",
        "--set-json",
        `api.extraEnv=${switched}`,
        "--set-json",
        `worker.extraEnv=${switched}`,
      ];
      const values = [...base, "--set", "migrations.enabled=false"];
      const live = { "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" } };
      const refused = await standaloneCheck(values, live);
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain(
        "The catalog import Job would start with OPENGENI_SANDBOX_BACKEND=opensandbox",
      );
      expect(
        await standaloneCheck([...values, "--set", "catalogImport.enabled=false"], live),
      ).toEqual({ code: 0, err: "" });
      // The migration Job checks it too.
      const migrating = await hookCheck(base, live);
      expect(migrating).toThrow("The catalog import Job would start with");
    });

    test.skipIf(!helm)("the standalone hook runs as the workloads' ServiceAccount", async () => {
      const job = async (values: string[]) => {
        const rendered = await helmTemplate([...offline, "--set", "api.enabled=false", ...values]);
        expect({ code: rendered.exitCode, err: rendered.stderr }).toEqual({ code: 0, err: "" });
        const found = parseManifests<{
          kind: string;
          metadata: { name: string };
          spec: { template: { spec: Record<string, unknown> } };
        }>(rendered.stdout).find(
          (item) => item.kind === "Job" && item.metadata.name.endsWith("-sandbox-backend-check"),
        );
        const pod = found?.spec.template.spec ?? {};
        return { sa: pod.serviceAccountName, automount: pod.automountServiceAccountToken };
      };
      // An existing account may carry the registry credentials.
      expect(
        await job(["--set", "serviceAccount.create=false", "--set", "serviceAccount.name=my-sa"]),
      ).toEqual({ sa: "my-sa", automount: false });
      // The chart's own account carries no pull credentials and may not exist
      // yet while the hook runs (before install, or renamed in this upgrade).
      for (const values of [
        [],
        ["--is-upgrade"],
        ["--is-upgrade", "--set", "serviceAccount.name=renamed"],
      ]) {
        expect(await job(values)).toEqual({ sa: undefined, automount: false });
      }
    });

    test.skipIf(!helm)(
      "a post-upgrade migration hook: the standalone hook checks first",
      async () => {
        const values = [
          ...offline,
          "--set",
          "secret.existingSecret=my-runtime",
          ...migrationHook("post-install,post-upgrade"),
        ];
        const refused = await standaloneCheck(values, {
          "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        });
        expect(refused.code).not.toBe(0);
        expect(refused.err).toContain("would start with OPENGENI_SANDBOX_BACKEND=opensandbox");
        expect(
          await standaloneCheck(values, {
            "Secret/my-runtime": { OPENGENI_SANDBOX_BACKEND: "compute" },
          }),
        ).toEqual({ code: 0, err: "" });
      },
    );

    test.skipIf(!helm)(
      "a post-upgrade migration hook: its own Secret is checked first",
      async () => {
        // The migration Job reads a separate migration Secret last, so that
        // Secret decides for it; it would only fail after the rollout.
        const values = [
          ...offline,
          "--set",
          "secret.existingSecret=my-runtime",
          "--set",
          "migrations.secret.existingSecret=my-migrations",
          ...migrationHook("post-install,post-upgrade"),
        ];
        const runtime = { OPENGENI_SANDBOX_BACKEND: "compute" };
        const refused = await standaloneCheck(values, {
          "Secret/my-runtime": runtime,
          "Secret/my-migrations": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        });
        expect(refused.code).not.toBe(0);
        expect(refused.err).toContain(
          "The migration Job would start with OPENGENI_SANDBOX_BACKEND=opensandbox",
        );
        for (const migrations of [{ OPENGENI_SANDBOX_BACKEND: "compute" }, { other: "x" }]) {
          expect(
            await standaloneCheck(values, {
              "Secret/my-runtime": runtime,
              "Secret/my-migrations": migrations,
            }),
          ).toEqual({ code: 0, err: "" });
        }
      },
    );

    test.skipIf(!helm)("migrations off: the standalone hook checks the API", async () => {
      const values = [
        ...offline,
        "--set",
        "migrations.enabled=false",
        "--set",
        "catalogImport.enabled=false",
        ...secretRef("api", "api-backend"),
      ];
      const refused = await standaloneCheck(values, {
        "Secret/api-backend": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
      });
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain("The api would start with");
      expect(
        await standaloneCheck(values, {
          "Secret/api-backend": { OPENGENI_SANDBOX_BACKEND: "selfhosted" },
        }),
      ).toEqual({ code: 0, err: "" });
    });

    const migrationHook = (hook: string) => [
      "--set-json",
      `migrations.annotations=${JSON.stringify({
        "helm.sh/hook": hook,
        "helm.sh/hook-delete-policy": "before-hook-creation,hook-succeeded",
        "helm.sh/hook-weight": "-5",
      })}`,
    ];

    test.skipIf(!helm)(
      "the standalone hook renders unless the migration Job checks first",
      async () => {
        for (const [values, expected] of [
          [[], false],
          [["--set", "api.enabled=false"], true],
          [["--set", "migrations.enabled=false"], true],
          [["--set", "api.enabled=false", "--set", "worker.enabled=false"], false],
          // A migration hook moved after the rollout no longer checks first.
          [migrationHook("post-install,post-upgrade"), true],
          [migrationHook("pre-install, pre-upgrade"), false],
        ] as const) {
          const rendered = await helmTemplate(["--is-upgrade", ...offline, ...values]);
          expect(rendered.exitCode).toBe(0);
          const names = parseManifests<Manifest>(rendered.stdout)
            .filter((item) => item.kind === "Job")
            .map((item) => item.metadata.name);
          expect({
            values,
            standalone: names.some((name) => name.endsWith("-sandbox-backend-check")),
          }).toEqual({
            values,
            standalone: expected,
          });
        }
      },
    );

    test.skipIf(!helm)("a backend set through $(NAME) expansion is refused", async () => {
      // The API pod would expand it with its own earlier variables, which no
      // hook has, so the render stops and asks for a literal or a key reference.
      for (const workload of ["api", "worker"]) {
        const { code, out, err } = await render({
          config: { OPENGENI_SANDBOX_BACKEND: "compute" },
          [workload]: {
            extraEnv: [
              {
                name: "RUNTIME_BACKEND",
                valueFrom: {
                  secretKeyRef: { name: "backend", key: "value" },
                },
              },
              {
                name: "OPENGENI_SANDBOX_BACKEND",
                value: "$(RUNTIME_BACKEND)",
              },
            ],
          },
        });
        expect(code).not.toBe(0);
        expect(out).toBe("");
        expect(err).toContain(
          `${workload}.extraEnv OPENGENI_SANDBOX_BACKEND uses Kubernetes variable expansion`,
        );
      }
    });

    test.skipIf(!helm)("the standalone hook never copies a chart Secret value", async () => {
      // A backend reference to the wrong key of the chart-made Secret must not
      // put that credential into the Job, which is readable without Secret
      // access. The render judges chart-owned values and passes only the result.
      const synthetic = "synthetic-credential-7f3a9c";
      const values = [
        "--set",
        "api.enabled=false",
        "--set",
        "secret.create=true",
        "--set",
        `secret.stringData.API_TOKEN=${synthetic}`,
        "--set",
        "secret.stringData.OPENGENI_SANDBOX_BACKEND=compute",
        "--set-json",
        `worker.extraEnv=${JSON.stringify([
          {
            name: "OPENGENI_SANDBOX_BACKEND",
            valueFrom: { secretKeyRef: { name: "t-opengeni-runtime", key: "API_TOKEN" } },
          },
        ])}`,
      ];
      const rendered = await helmTemplate(["--is-upgrade", ...values]);
      expect({ code: rendered.exitCode, err: rendered.stderr }).toEqual({ code: 0, err: "" });
      const job = parseManifests<Manifest>(rendered.stdout).find(
        (item) => item.kind === "Job" && item.metadata.name.endsWith("-sandbox-backend-check"),
      );
      expect(job).toBeDefined();
      expect(JSON.stringify(job)).not.toContain(synthetic);
      expect(await standaloneCheck(values, {})).toEqual({ code: 0, err: "" });
    });

    test.skipIf(!helm)("a backend read from a downward-API field is refused", async () => {
      // Only the pod can resolve it, so no hook could check it.
      for (const [workload, valueFrom] of [
        ["api", { fieldRef: { fieldPath: "metadata.annotations['backend']" } }],
        ["worker", { resourceFieldRef: { resource: "limits.cpu" } }],
      ] as const) {
        const { code, out, err } = await render({
          config: { OPENGENI_SANDBOX_BACKEND: "compute" },
          [workload]: { extraEnv: [{ name: "OPENGENI_SANDBOX_BACKEND", valueFrom }] },
        });
        expect(code).not.toBe(0);
        expect(out).toBe("");
        expect(err).toContain(
          `${workload}.extraEnv OPENGENI_SANDBOX_BACKEND reads a source the upgrade check`,
        );
      }
      // A disabled workload's setting doesn't matter.
      const disabled = await render({
        config: { OPENGENI_SANDBOX_BACKEND: "compute" },
        worker: {
          enabled: false,
          extraEnv: [
            {
              name: "OPENGENI_SANDBOX_BACKEND",
              valueFrom: { fieldRef: { fieldPath: "metadata.name" } },
            },
          ],
        },
      });
      expect({ code: disabled.code, err: disabled.err }).toEqual({ code: 0, err: "" });
    });

    test.skipIf(!helm)("a disabled worker isn't checked", async () => {
      const values = [...offline, "--set", "worker.enabled=false", ...secretRef("worker", "w")];
      expect(
        await hookCheck(values, {
          "Secret/w": { OPENGENI_SANDBOX_BACKEND: "opensandbox" },
        }),
      ).not.toThrow();
    });
  });

  test("the chart has no OpenSandbox resources left", async () => {
    const templates = await readdir(resolve(chart, "templates"));
    expect(templates.filter((file) => file.toLowerCase().includes("opensandbox"))).toEqual([]);
    for (const file of templates.filter((name) => /\.(?:ya?ml|tpl)$/u.test(name))) {
      // The guard and its hook Job name the removed backend to refuse it.
      if (
        file === "_retired-sandbox-backend.tpl" ||
        file === "retired-sandbox-backend-check-job.yaml"
      )
        continue;
      const text = await readFile(resolve(chart, "templates", file), "utf8");
      expect({ file, mentions: /opensandbox/iu.test(text) }).toEqual({
        file,
        mentions: false,
      });
    }
  });
});
