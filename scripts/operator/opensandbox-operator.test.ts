import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseOpenSandboxConformanceArgs } from "./opensandbox-conformance";
import {
  executeBounded,
  loadProfilePassed,
  parseOpenSandboxLoadArgs,
  percentile,
} from "./opensandbox-load-profile";
import { parseAllDocuments } from "yaml";
import {
  forbiddenEnvironmentNames,
  metadataEgressPolicyGaps,
  namespaceLabels,
  networkPolicyTypes,
  parseOpenSandboxClusterVerificationArgs,
  sandboxIngressPolicyGaps,
  selectorMatchesLabels,
  selectorSelectsEverything,
  verifyOpenSandboxCluster,
} from "./verify-opensandbox-cluster";

async function shippedPolicies(file: string): Promise<Record<string, unknown>[]> {
  return parseAllDocuments(
    await readFile(resolve(import.meta.dir, `../../deploy/stacks/${file}`), "utf8"),
  ).map((document) => document.toJS());
}

const IMAGE = `registry.example.test/sandbox@sha256:${"a".repeat(64)}`;

describe("OpenSandbox operator harnesses", () => {
  test("parses immutable conformance and bounded load inputs", () => {
    expect(
      parseOpenSandboxConformanceArgs(["--api-key", "key", "--image", IMAGE], {}),
    ).toMatchObject({ ttlSeconds: 3600, image: IMAGE, signedEndpoints: false });
    expect(
      parseOpenSandboxConformanceArgs(
        ["--api-key", "key", "--image", IMAGE, "--signed-endpoints"],
        {},
      ),
    ).toMatchObject({ signedEndpoints: true });
    expect(
      parseOpenSandboxLoadArgs(
        ["--profile", "500", "--tier", "cold-node", "--api-key", "key", "--image", IMAGE],
        {},
      ),
    ).toMatchObject({ profile: "500", count: 500, tier: "cold-node" });
    expect(() =>
      parseOpenSandboxLoadArgs(["--api-key", "key", "--image", "moving:latest"], {}),
    ).toThrow("immutable OCI digest");
    expect(
      parseOpenSandboxLoadArgs(
        [
          "--tier",
          "warm-pool",
          "--pool-ref",
          "opengeni-warm",
          "--api-key",
          "key",
          "--image",
          IMAGE,
        ],
        {},
      ),
    ).toMatchObject({ tier: "warm-pool", poolRef: "opengeni-warm" });
    expect(() =>
      parseOpenSandboxLoadArgs(["--tier", "warm-pool", "--api-key", "key", "--image", IMAGE], {}),
    ).toThrow("requires --pool-ref");
    expect(() =>
      parseOpenSandboxLoadArgs(
        ["--pool-ref", "opengeni-warm", "--api-key", "key", "--image", IMAGE],
        {},
      ),
    ).toThrow("requires --tier warm-pool");
  });

  test("bounds load concurrency and computes nearest-rank percentiles", async () => {
    let active = 0;
    let peak = 0;
    await executeBounded(31, 4, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Bun.sleep(1);
      active -= 1;
    });
    expect(peak).toBe(4);
    expect(percentile([1, 2, 3, 4, 5], 95)).toBe(5);
  });

  test("cannot pass a load profile while exact cleanup failed or retained sessions remain", () => {
    expect(
      loadProfilePassed({
        successRate: 1,
        minimumSuccessRate: 0.99,
        exactDeleteAttempted: 50,
        exactDeleteSucceeded: 49,
        retainedSessions: 1,
      }),
    ).toBe(false);
    expect(
      loadProfilePassed({
        successRate: 0.998,
        minimumSuccessRate: 0.99,
        exactDeleteAttempted: 500,
        exactDeleteSucceeded: 500,
        retainedSessions: 0,
      }),
    ).toBe(true);
  });

  test("detects forbidden control-plane credentials in sandbox Pod env", () => {
    expect(
      forbiddenEnvironmentNames({
        items: [
          {
            spec: {
              containers: [{ env: [{ name: "SAFE" }, { name: "OPENGENI_DATABASE_URL" }] }],
            },
          },
        ],
      }),
    ).toEqual(["OPENGENI_DATABASE_URL"]);
    expect(parseOpenSandboxClusterVerificationArgs(["--expect-zero"])).toMatchObject({
      expectZero: true,
      namespace: "opensandbox",
    });
  });

  test("reads whether the sandbox namespace's policy objects deny the metadata endpoints", async () => {
    const shipped = parseAllDocuments(
      await readFile(
        resolve(
          import.meta.dir,
          "../../deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml",
        ),
        "utf8",
      ),
    ).map((document) => document.toJS());
    expect(metadataEgressPolicyGaps({ items: shipped })).toEqual([]);

    expect(metadataEgressPolicyGaps({ items: [] })).toEqual([
      "no egress NetworkPolicy selects every Pod in the namespace",
    ]);

    // Allows add up: a second, permissive policy reopens what the first denies.
    const permissive = {
      metadata: { name: "allow-all-egress" },
      spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] },
    };
    expect(metadataEgressPolicyGaps({ items: [...shipped, permissive] })).toEqual([
      "allow-all-egress has an egress rule with no destination, which allows every address",
    ]);

    const linkLocal = {
      metadata: { name: "link-local" },
      spec: {
        podSelector: { matchLabels: { app: "one" } },
        policyTypes: ["Egress"],
        egress: [{ to: [{ ipBlock: { cidr: "169.254.0.0/16", except: ["169.254.169.254/32"] } }] }],
      },
    };
    expect(metadataEgressPolicyGaps({ items: [...shipped, linkLocal] })).toEqual([
      "link-local allows 169.254.169.252 through ipBlock 169.254.0.0/16",
    ]);

    // A wider exception covers the address; an ingress-only policy isolates nothing.
    const strict = {
      metadata: { name: "strict" },
      spec: {
        podSelector: {},
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              {
                ipBlock: {
                  cidr: "0.0.0.0/0",
                  except: ["169.254.0.0/16", "168.63.129.16/32", "100.64.0.0/10"],
                },
              },
            ],
          },
        ],
      },
    };
    expect(metadataEgressPolicyGaps({ items: [strict] })).toEqual([]);

    // An IPv6 block is a gap the check cannot judge: on an IPv4-only Cilium
    // cluster `::/0` also allows external IPv4, metadata included.
    const ipv6 = {
      metadata: { name: "ipv6-egress" },
      spec: {
        podSelector: {},
        policyTypes: ["Egress"],
        egress: [{ to: [{ ipBlock: { cidr: "::/0" } }] }],
      },
    };
    expect(metadataEgressPolicyGaps({ items: [ipv6] })).toEqual([
      "ipv6-egress has an IPv6 ipBlock ::/0, which this check cannot judge",
    ]);
    expect(metadataEgressPolicyGaps({ items: [...shipped, ipv6] })).toEqual([
      "ipv6-egress has an IPv6 ipBlock ::/0, which this check cannot judge",
    ]);
    expect(
      metadataEgressPolicyGaps({
        items: [{ metadata: { name: "in" }, spec: { podSelector: {}, policyTypes: ["Ingress"] } }],
      }),
    ).toEqual(["no egress NetworkPolicy selects every Pod in the namespace"]);

    expect(
      parseOpenSandboxClusterVerificationArgs(["--expect-metadata-egress-denied"]),
    ).toMatchObject({ expectMetadataEgressDenied: true, expectZero: false });
    expect(parseOpenSandboxClusterVerificationArgs([])).toMatchObject({
      expectMetadataEgressDenied: false,
    });
  });

  test("an egress rule counts without policyTypes, and every empty selector selects every Pod", async () => {
    const shipped = await shippedPolicies("opensandbox-sandbox-egress-networkpolicy.yaml");

    // policyTypes left out: egress rules make it an egress policy.
    const implicit = {
      metadata: { name: "implicit-egress" },
      spec: { podSelector: { matchLabels: { app: "one" } }, egress: [{}] },
    };
    expect(networkPolicyTypes(implicit)).toEqual(["Ingress", "Egress"]);
    expect(networkPolicyTypes({ spec: { podSelector: {} } })).toEqual(["Ingress"]);
    expect(networkPolicyTypes({ spec: { podSelector: {}, egress: [] } })).toEqual(["Ingress"]);
    expect(metadataEgressPolicyGaps({ items: [...shipped, implicit] })).toEqual([
      "implicit-egress has an egress rule with no destination, which allows every address",
    ]);

    for (const podSelector of [
      {},
      { matchLabels: {} },
      { matchExpressions: [] },
      { matchLabels: {}, matchExpressions: [] },
    ]) {
      expect(selectorSelectsEverything(podSelector)).toBe(true);
      const spec = { ...(shipped[0]?.spec as Record<string, unknown>), podSelector };
      expect(metadataEgressPolicyGaps({ items: [{ ...shipped[0], spec }] })).toEqual([]);
    }
    for (const podSelector of [
      { matchLabels: { app: "one" } },
      { matchExpressions: [{ key: "app", operator: "Exists" }] },
    ]) {
      expect(selectorSelectsEverything(podSelector)).toBe(false);
      const spec = { ...(shipped[0]?.spec as Record<string, unknown>), podSelector };
      expect(metadataEgressPolicyGaps({ items: [{ ...shipped[0], spec }] })).toEqual([
        "no egress NetworkPolicy selects every Pod in the namespace",
      ]);
    }
  });

  test("evaluates label selectors the way Kubernetes does", () => {
    const labels = { "kubernetes.io/metadata.name": "opensandbox", tier: "sandbox" };
    expect(selectorMatchesLabels({ matchLabels: { tier: "sandbox" } }, labels)).toBe(true);
    expect(selectorMatchesLabels({ matchLabels: { tier: "system" } }, labels)).toBe(false);
    const expression = (operator: string, values?: string[]) =>
      selectorMatchesLabels(
        { matchExpressions: [{ key: "tier", operator, ...(values ? { values } : {}) }] },
        labels,
      );
    expect(expression("In", ["sandbox", "x"])).toBe(true);
    expect(expression("In", ["x"])).toBe(false);
    expect(expression("NotIn", ["sandbox"])).toBe(false);
    expect(expression("NotIn", ["x"])).toBe(true);
    expect(expression("Exists")).toBe(true);
    expect(expression("DoesNotExist")).toBe(false);
    // Unreadable: the caller treats it as a match.
    expect(expression("Gt", ["1"])).toBeNull();

    expect(namespaceLabels({ metadata: { labels: { team: "a" } } }, "opensandbox")).toEqual({
      team: "a",
      "kubernetes.io/metadata.name": "opensandbox",
    });
  });

  test("reads whether the sandbox namespace's policy objects keep sandboxes from reaching each other", async () => {
    const ingress = await shippedPolicies("opensandbox-sandbox-ingress-networkpolicy.yaml");
    const egress = await shippedPolicies("opensandbox-sandbox-egress-networkpolicy.yaml");
    const labels = namespaceLabels({}, "opensandbox");
    const gaps = (...items: unknown[]) => sandboxIngressPolicyGaps({ items }, labels);

    expect(gaps(...ingress, ...egress)).toEqual([]);
    expect(gaps()).toEqual(["no ingress NetworkPolicy selects every Pod in the namespace"]);
    // An egress-only policy isolates no Pod for ingress.
    expect(gaps(...egress)).toEqual([
      "no ingress NetworkPolicy selects every Pod in the namespace",
    ]);

    const allowing = (name: string, from: unknown[] | undefined, extra = {}) => ({
      metadata: { name },
      spec: { podSelector: {}, ingress: [from === undefined ? {} : { from }], ...extra },
    });
    // No policyTypes: still an ingress policy, and a rule without sources allows everyone.
    expect(gaps(...ingress, allowing("allow-all", undefined))).toEqual([
      "allow-all has an ingress rule with no source, which allows every Pod and address",
    ]);
    expect(
      gaps(...ingress, allowing("same-ns", [{ podSelector: { matchLabels: { a: "b" } } }])),
    ).toEqual(["same-ns allows Pods in the sandbox namespace"]);
    expect(gaps(...ingress, allowing("all-ns", [{ namespaceSelector: {} }]))).toEqual([
      "all-ns allows Pods in namespaces that include the sandbox namespace",
    ]);
    expect(
      gaps(
        ...ingress,
        allowing("own-ns", [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "opensandbox" } },
            podSelector: { matchLabels: { app: "browser" } },
          },
        ]),
      ),
    ).toEqual(["own-ns allows Pods in namespaces that include the sandbox namespace"]);
    expect(gaps(...ingress, allowing("cidr", [{ ipBlock: { cidr: "10.0.0.0/8" } }]))).toEqual([
      "cidr allows ipBlock 10.0.0.0/8, which may include sandbox Pod addresses",
    ]);
    // Another namespace, by name or by excluding the sandbox namespace, is fine.
    expect(
      gaps(
        ...ingress,
        allowing("monitoring", [
          { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } } },
          {
            namespaceSelector: {
              matchExpressions: [
                { key: "kubernetes.io/metadata.name", operator: "NotIn", values: ["opensandbox"] },
              ],
            },
          },
        ]),
      ),
    ).toEqual([]);
    // A policy that selects only some Pods does not isolate the rest.
    expect(
      gaps({
        ...ingress[0],
        spec: {
          ...(ingress[0]?.spec as Record<string, unknown>),
          podSelector: { matchLabels: { a: "b" } },
        },
      }),
    ).toEqual(["no ingress NetworkPolicy selects every Pod in the namespace"]);

    expect(
      parseOpenSandboxClusterVerificationArgs(["--expect-sandbox-ingress-isolated"]),
    ).toMatchObject({ expectSandboxIngressIsolated: true, expectMetadataEgressDenied: false });
    expect(parseOpenSandboxClusterVerificationArgs([])).toMatchObject({
      expectSandboxIngressIsolated: false,
    });
  });

  test("reads NetworkPolicies and the sandbox Namespace only when a flag asks for them", async () => {
    const egress = await shippedPolicies("opensandbox-sandbox-egress-networkpolicy.yaml");
    const ingress = await shippedPolicies("opensandbox-sandbox-ingress-networkpolicy.yaml");
    const reads: string[] = [];
    // A credential limited to the two OpenSandbox namespaces: it cannot list
    // NetworkPolicies unless granted, and never reads a cluster-scoped object.
    const restricted = (allowPolicies: boolean) => (args: string[]) => {
      const call = args.join(" ");
      reads.push(call);
      if (call === "get namespace opensandbox -o json") throw new Error("forbidden: namespaces");
      if (call.includes("networkpolicies")) {
        if (!allowPolicies) throw new Error("forbidden: networkpolicies");
        return { items: [...egress, ...ingress] };
      }
      if (call.includes("svc")) return { spec: { type: "ClusterIP" } };
      if (call.includes("deployment")) {
        return {
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    env: [
                      {
                        name: "OPENSANDBOX_SERVER_API_KEY",
                        valueFrom: {
                          secretKeyRef: { name: "opensandbox-api-key", key: "api-key" },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        };
      }
      return { items: [] };
    };

    const plain = verifyOpenSandboxCluster(
      parseOpenSandboxClusterVerificationArgs([]),
      restricted(false),
    );
    expect(plain.passed).toBe(true);
    expect(plain.checks.metadataEgressDeniedByPolicyObjects).toBeNull();
    expect(plain.checks.sandboxIngressIsolatedByPolicyObjects).toBeNull();
    expect(plain.metadataEgressPolicyGaps).toBeNull();
    expect(
      reads.some((call) => call.includes("networkpolicies") || call.startsWith("get namespace")),
    ).toBe(false);

    reads.length = 0;
    const egressOnly = verifyOpenSandboxCluster(
      parseOpenSandboxClusterVerificationArgs(["--expect-metadata-egress-denied"]),
      restricted(true),
    );
    expect(egressOnly.passed).toBe(true);
    expect(egressOnly.checks.metadataEgressDeniedByPolicyObjects).toBe(true);
    expect(egressOnly.checks.sandboxIngressIsolatedByPolicyObjects).toBeNull();
    expect(reads.some((call) => call.startsWith("get namespace"))).toBe(false);

    // The ingress check needs the Namespace's labels and fails loudly without them.
    expect(() =>
      verifyOpenSandboxCluster(
        parseOpenSandboxClusterVerificationArgs(["--expect-sandbox-ingress-isolated"]),
        restricted(true),
      ),
    ).toThrow("forbidden: namespaces");
  });

  test("chart preparation reserves stdout for the packaged chart path", async () => {
    const script = await readFile(resolve(import.meta.dir, "prepare-opensandbox-chart.sh"), "utf8");

    expect(script.match(/sha256sum -c - >&2/g)).toHaveLength(5);
    expect(script).toContain('helm lint "$chart_dir" >&2');
    expect(script).toContain('helm package "$chart_dir" --destination "$out_dir" >&2');
    expect(script.trimEnd()).toEndWith("printf '%s\\n' \"$chart_archive\"");
  });

  test("chart preparation pins chart file contents, not tar/gzip bytes", async () => {
    const script = await readFile(resolve(import.meta.dir, "prepare-opensandbox-chart.sh"), "utf8");
    const lock = await readFile(
      resolve(import.meta.dir, "../../deploy/stacks/opensandbox-source.lock"),
      "utf8",
    );
    // Archive bytes and modes vary with the local tar, gzip and umask, so a
    // packaged-archive hash did not reproduce on other machines.
    expect(script).not.toContain("OPENSANDBOX_PACKAGED_CHART_SHA256");
    expect(lock).not.toContain("OPENSANDBOX_PACKAGED_CHART_SHA256");
    expect(lock).toMatch(/^OPENSANDBOX_CHART_FILES_SHA256=[0-9a-f]{64}$/m);
    expect(script).toContain(
      'printf \'%s  %s\\n\' "$OPENSANDBOX_CHART_FILES_SHA256" "$chart_manifest" | sha256sum -c - >&2',
    );
    expect(script).toContain(
      "find opensandbox -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum",
    );
  });

  test("post-renderer pins the ingress digest alongside controller and server", async () => {
    const lock = await readFile(
      resolve(import.meta.dir, "../../deploy/stacks/opensandbox-source.lock"),
      "utf8",
    );
    expect(lock).toContain(
      "OPENSANDBOX_INGRESS_IMAGE=docker.io/opensandbox/ingress@sha256:450cdae23c7987e6b4974e56577f9569cc0eb7e48e54eff88c11f023db3b35b4",
    );
    const rendered = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(
        "bash",
        [resolve(import.meta.dir, "opensandbox-image-post-renderer.sh")],
        {
          cwd: resolve(import.meta.dir, "../.."),
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolvePromise(stdout);
        else reject(new Error(stderr || `post-renderer exited ${String(code)}`));
      });
      child.stdin.end(
        "image: docker.io/opensandbox/ingress:v1.0.10\nother: sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/ingress:v1.0.10\n",
      );
    });
    expect(rendered).toContain(
      "docker.io/opensandbox/ingress@sha256:450cdae23c7987e6b4974e56577f9569cc0eb7e48e54eff88c11f023db3b35b4",
    );
    expect(rendered).not.toContain("ingress:v1.0.10");
  });

  test("materializes secure-access TOML from env without logging secrets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "osb-secure-"));
    const source = join(dir, "config.toml");
    const dest = join(dir, "runtime.toml");
    await writeFile(
      source,
      `[ingress]\nmode = "gateway"\n\ngateway.address = "gw.example"\ngateway.route.mode = "uri"\n`,
    );
    const child = spawn(
      "python3",
      [resolve(import.meta.dir, "opensandbox-materialize-secure-access-config.py")],
      {
        cwd: dir,
        env: {
          ...process.env,
          SANDBOX_CONFIG_PATH: source,
          OPENSANDBOX_RUNTIME_CONFIG_PATH: dest,
          OPENSANDBOX_SECURE_ACCESS_KEYS: "a=dGVzdC1rZXktYnl0ZXMtZm9yLXVuaXQ=",
          OPENSANDBOX_SECURE_ACCESS_ACTIVE_KEY: "a",
        },
      },
    );
    const stderr = await new Promise<string>((resolvePromise, reject) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        err += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolvePromise(err + out);
        else reject(new Error(err || `materializer exited ${String(code)}`));
      });
    });
    expect(stderr).toContain("materialized");
    expect(stderr).not.toContain("dGVzdC1rZXktYnl0ZXMtZm9yLXVuaXQ=");
    const rendered = await readFile(dest, "utf8");
    expect(rendered).toContain("[ingress.secure_access]");
    expect(rendered).toContain('active_key = "a"');
    expect(rendered).toContain('key = "dGVzdC1rZXktYnl0ZXMtZm9yLXVuaXQ="');
    expect(rendered).toContain('mode = "gateway"');
  });

  test("post-renderer injects a secure-access runtime-config initContainer", async () => {
    const fixture = `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: opensandbox-server
spec:
  template:
    spec:
      containers:
        - name: main
          image: docker.io/opensandbox/server:v0.2.2
          args: ["--config", "/etc/opensandbox/config.toml"]
          env:
            - name: SANDBOX_CONFIG_PATH
              value: /etc/opensandbox/config.toml
            - name: OPENSANDBOX_SECURE_ACCESS_KEYS
              valueFrom:
                secretKeyRef:
                  name: opensandbox-secure-access
                  key: keys
            - name: OPENSANDBOX_SECURE_ACCESS_ACTIVE_KEY
              valueFrom:
                secretKeyRef:
                  name: opensandbox-secure-access
                  key: active-key
          volumeMounts:
            - name: config
              mountPath: /etc/opensandbox/config.toml
              subPath: config.toml
              readOnly: true
      volumes:
        - name: config
          configMap:
            name: opensandbox-server-config
---
apiVersion: v1
kind: Service
metadata:
  name: opensandbox-server
`;
    const rendered = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(
        "bash",
        [resolve(import.meta.dir, "opensandbox-image-post-renderer.sh")],
        {
          cwd: resolve(import.meta.dir, "../.."),
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolvePromise(stdout);
        else reject(new Error(stderr || `post-renderer exited ${String(code)}`));
      });
      child.stdin.end(fixture);
    });
    expect(rendered).toContain("materialize-secure-access-config");
    expect(rendered).toContain("/runtime-config/config.toml");
    expect(rendered).toContain("opensandbox-secure-access-runtime-config");
    expect(rendered).toContain("kind: Service");
    expect(rendered).toContain("docker.io/opensandbox/server@sha256:");
    expect(rendered).not.toContain("value: a=");
  });

  test("ships the Channel B signed-endpoint proof as an operator script", async () => {
    const source = await readFile(
      resolve(import.meta.dir, "opensandbox-signed-endpoint-proof.ts"),
      "utf8",
    );
    expect(source).toContain("signedEndpoints: true");
    expect(source).toContain("resolveExposedPort");
    expect(source).toContain("redactOpenSandboxSignedUriPath");
    expect(source).toContain("isOpenSandboxLifecycleProxyPath");
    expect(source).toContain("parseOpenSandboxSignedUriPath");
    expect(source).not.toContain("OpenSandbox-Secure-Access");
  });
});
