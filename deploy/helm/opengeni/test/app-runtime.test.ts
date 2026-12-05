import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");

type Manifest = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec?: any;
};

const ENABLED = {
  appRuntime: { enabled: true, sitesDomain: "sites.example.com", image: { tag: "sha-abc" } },
  config: { OPENGENI_PUBLIC_BASE_URL: "https://app.example.com/" },
};

async function render(values: Record<string, unknown>) {
  if (!helm) throw Error("helm required for app runtime chart tests");
  const child = Bun.spawn([helm, "template", "rt", chart, "--namespace", "og", "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const manifests =
    code === 0
      ? parseAllDocuments(stdout)
          .map((document) => document.toJS() as Manifest | null)
          .filter((item): item is Manifest => !!item)
      : [];
  return { manifests, stderr, code };
}

const find = (manifests: Manifest[], kind: string, name: string) =>
  manifests.find((item) => item.kind === kind && item.metadata.name === name);
const config = (manifests: Manifest[]) => find(manifests, "ConfigMap", "rt-opengeni-config")!.data!;
const env = (deployment: Manifest) =>
  Object.fromEntries(
    (
      deployment.spec.template.spec.containers[0].env as Array<{
        name: string;
        value?: string;
        valueFrom?: { secretKeyRef?: { name: string; key: string }; resourceFieldRef?: unknown };
      }>
    ).map((item) => [
      item.name,
      item.value ??
        (item.valueFrom?.secretKeyRef
          ? `(secret ${item.valueFrom.secretKeyRef.name}/${item.valueFrom.secretKeyRef.key})`
          : "(from the pod)"),
    ]),
  );

describe("self-hosted app runtime chart", () => {
  test("is off by default: no workloads and no Sites settings", async () => {
    const { manifests, code } = await render({});
    expect(code).toBe(0);
    expect(
      manifests.filter((item) =>
        item.metadata.labels?.["app.kubernetes.io/component"]?.startsWith("app-runtime"),
      ),
    ).toEqual([]);
    expect(
      Object.keys(config(manifests)).filter((key) => key.startsWith("OPENGENI_SITES_")),
    ).toEqual([]);
  });

  test("enabled: one gateway on a kept volume, a locked-down runner, and the API wired to them", async () => {
    const { manifests, code, stderr } = await render(ENABLED);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(config(manifests)).toMatchObject({
      OPENGENI_SITES_DOMAIN: "sites.example.com",
      OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN: "http://rt-opengeni-app-runtime.og.svc:8080",
      OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED: "true",
      OPENGENI_SITES_LIVE_ENABLED: "true",
      OPENGENI_SITES_SERVER_CODE_ENABLED: "true",
    });
    const pvc = find(manifests, "PersistentVolumeClaim", "rt-opengeni-app-runtime-data")!;
    expect(pvc.metadata.annotations).toEqual({ "helm.sh/resource-policy": "keep" });
    const gateway = find(manifests, "Deployment", "rt-opengeni-app-runtime")!;
    expect(gateway.spec.replicas).toBe(1);
    expect(gateway.spec.strategy).toEqual({ type: "Recreate" });
    expect(gateway.spec.template.spec.containers[0].image).toBe(
      "ghcr.io/cloudgeni-ai/opengeni-app-runtime:sha-abc",
    );
    expect(env(gateway)).toMatchObject({
      APP_RUNTIME_MODE: "gateway",
      APP_SERVER_RUNNER_ADDRESS: "rt-opengeni-app-runtime-runner.og.svc:8081",
      API_ORIGIN: "http://rt-opengeni-api.og.svc:8000",
      APP_ORIGIN: "https://app.example.com",
      SITES_DOMAIN: "sites.example.com",
      GATEWAY_SECRET: "(secret opengeni-runtime/OPENGENI_SITES_GATEWAY_SECRET)",
      APP_RUNNER_TOKEN: "(secret rt-opengeni-app-runtime-runner-token/token)",
    });
    expect(gateway.spec.template.spec.containers[0].readinessProbe.failureThreshold).toBe(34);
    expect(gateway.spec.template.spec.terminationGracePeriodSeconds).toBe(10);
    // Only the gateway and the runner hold the runner token; both restart when it changes.
    const token = find(manifests, "Secret", "rt-opengeni-app-runtime-runner-token")!;
    expect(Buffer.from(token.data!.token!, "base64").toString()).toMatch(/^[A-Za-z0-9]{48}$/u);
    expect(find(manifests, "Service", "rt-opengeni-app-runtime")!.spec.ports[0]).toMatchObject({
      name: "http",
      port: 8080,
    });

    const runner = find(manifests, "Deployment", "rt-opengeni-app-runtime-runner")!;
    const pod = runner.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.enableServiceLinks).toBe(false);
    // Isolated by default: a pod user namespace, no sandboxed runtime needed.
    expect(pod.hostUsers).toBe(false);
    expect(pod.runtimeClassName).toBeUndefined();
    expect(pod.volumes).toEqual([{ name: "tmp", emptyDir: { sizeLimit: "64Mi" } }]);
    expect(pod.securityContext).toMatchObject({
      runAsNonRoot: true,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(pod.containers[0].securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    // No credentials: its mode, where the gateway is, and the token that lets only the gateway in.
    expect(env(runner)).toEqual({
      APP_RUNTIME_MODE: "runner",
      APP_RUNTIME_ISOLATION: "userNamespace",
      APP_RUNTIME_STALL_MS: "7000",
      GATEWAY_ADDRESS: "rt-opengeni-app-runtime.og.svc:8080",
      APP_RUNNER_TOKEN: "(secret rt-opengeni-app-runtime-runner-token/token)",
      APP_RUNTIME_MEMORY_LIMIT_BYTES: "(from the pod)",
    });
    // The runtime Secret (database, model keys, gateway secret) never reaches the runner.
    expect(JSON.stringify(runner)).not.toContain("opengeni-runtime");
    expect(pod.terminationGracePeriodSeconds).toBe(40);
    expect(pod.containers[0].resources.limits).toEqual({ memory: "512Mi" });
    expect(runner.spec.template.metadata.annotations["checksum/runner-token"]).toBe(
      gateway.spec.template.metadata.annotations["checksum/runner-token"],
    );
    const policy = find(manifests, "NetworkPolicy", "rt-opengeni-app-runtime-runner")!;
    expect(policy.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(policy.spec.egress).toHaveLength(2);
    expect(policy.spec.egress[0].ports).toEqual([{ port: 8080, protocol: "TCP" }]);
    expect(policy.spec.egress[1].ports.map((port: { port: number }) => port.port)).toEqual([
      53, 53,
    ]);
  });

  test("sandboxed runtime, explicit opt-out, autoscaling and SQL-only setups", async () => {
    const sandboxed = await render({
      ...ENABLED,
      appRuntime: {
        ...ENABLED.appRuntime,
        serverCode: {
          runtimeClassName: "gvisor",
          autoscaling: { enabled: true },
          resources: { limits: { memory: "768Mi" } },
        },
      },
    });
    expect(sandboxed.code).toBe(0);
    const sandboxedRunner = find(
      sandboxed.manifests,
      "Deployment",
      "rt-opengeni-app-runtime-runner",
    )!;
    const pod = sandboxedRunner.spec.template.spec;
    expect(pod.runtimeClassName).toBe("gvisor");
    expect(pod.hostUsers).toBeUndefined();
    expect(env(sandboxedRunner).APP_RUNTIME_ISOLATION).toBe("runtimeClass");
    expect(
      find(sandboxed.manifests, "HorizontalPodAutoscaler", "rt-opengeni-app-runtime-runner")!.spec
        .metrics[0].resource.target,
    ).toEqual({ type: "AverageValue", averageValue: "600m" });

    // No isolation beyond workerd only when asked for by name.
    const optOut = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { isolation: "none" } },
    });
    expect(optOut.code).toBe(0);
    const optOutRunner = find(optOut.manifests, "Deployment", "rt-opengeni-app-runtime-runner")!;
    expect(optOutRunner.spec.template.spec.hostUsers).toBeUndefined();
    expect(optOutRunner.spec.template.spec.runtimeClassName).toBeUndefined();
    expect(env(optOutRunner).APP_RUNTIME_ISOLATION).toBe("none");

    const sqlOnly = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { enabled: false } },
      config: { ...ENABLED.config, OPENGENI_SITES_LIVE_ENABLED: "false" },
    });
    expect(sqlOnly.code).toBe(0);
    expect(find(sqlOnly.manifests, "Deployment", "rt-opengeni-app-runtime-runner")).toBeUndefined();
    expect(
      find(sqlOnly.manifests, "Secret", "rt-opengeni-app-runtime-runner-token"),
    ).toBeUndefined();
    expect(
      env(find(sqlOnly.manifests, "Deployment", "rt-opengeni-app-runtime")!),
    ).not.toHaveProperty("APP_SERVER_RUNNER_ADDRESS");
    // An explicit config value wins over the chart's.
    expect(config(sqlOnly.manifests)).toMatchObject({
      OPENGENI_SITES_SERVER_CODE_ENABLED: "false",
      OPENGENI_SITES_LIVE_ENABLED: "false",
    });
  });

  test("defaults the image to the chart's release, like every other released image", async () => {
    const appVersion = (await Bun.file(resolve(chart, "Chart.yaml")).text()).match(
      /^appVersion: "?([^"\n]+)"?$/m,
    )![1];
    const released = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, image: { tag: "" } },
    });
    expect(released.code).toBe(0);
    for (const name of ["rt-opengeni-app-runtime", "rt-opengeni-app-runtime-runner"]) {
      expect(
        find(released.manifests, "Deployment", name)!.spec.template.spec.containers[0].image,
      ).toBe(`ghcr.io/cloudgeni-ai/opengeni-app-runtime:${appVersion}`);
    }
    const pinned = await render({
      ...ENABLED,
      appRuntime: {
        ...ENABLED.appRuntime,
        image: { tag: "", digest: `sha256:${"b".repeat(64)}` },
      },
    });
    expect(
      find(pinned.manifests, "Deployment", "rt-opengeni-app-runtime")!.spec.template.spec
        .containers[0].image,
    ).toBe(`ghcr.io/cloudgeni-ai/opengeni-app-runtime:${appVersion}@sha256:${"b".repeat(64)}`);
  });

  test("refuses to render without a Sites domain or the console origin", async () => {
    const noDomain = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, sitesDomain: "" },
    });
    expect(noDomain.stderr).toContain("appRuntime.sitesDomain");
    const noOrigin = await render({ appRuntime: ENABLED.appRuntime });
    expect(noOrigin.stderr).toContain("appRuntime.appOrigin");
    const plainOrigin = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, appOrigin: "http://app.example.com" },
    });
    expect(plainOrigin.stderr).toContain("must be the console's https:// origin");
    const gatewayStall = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, gateway: { stallSeconds: 2 } },
    });
    expect(gatewayStall.stderr).toContain("appRuntime.gateway.stallSeconds must be from 5 to 120");
    // The runner's stall time matters only with server code.
    const sqlOnlyStall = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { enabled: false, stallSeconds: 30 } },
    });
    expect(sqlOnlyStall.code).toBe(0);
    const longStall = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { stallSeconds: 30 } },
    });
    expect(longStall.stderr).toContain("appRuntime.serverCode.stallSeconds must be from 6 to 8");
    const unknownIsolation = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { isolation: "off" } },
    });
    expect(unknownIsolation.stderr).toContain(
      "appRuntime.serverCode.isolation must be userNamespace, runtimeClass or none",
    );
    const noRuntimeClass = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { isolation: "runtimeClass" } },
    });
    expect(noRuntimeClass.stderr).toContain("appRuntime.serverCode.runtimeClassName is required");
    // gVisor's own memory counts against the runner's limit.
    const smallSandbox = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { runtimeClassName: "gvisor" } },
    });
    expect(smallSandbox.stderr).toContain(
      "appRuntime.serverCode.resources.limits.memory must be at least 768Mi with runtimeClassName gvisor (got 512Mi;",
    );
    const gvisorWith = (memory: string | number) =>
      render({
        ...ENABLED,
        appRuntime: {
          ...ENABLED.appRuntime,
          serverCode: { runtimeClassName: "gvisor", resources: { limits: { memory } } },
        },
      });
    for (const memory of ["0.5Gi", "0.7Gi", "805306367"]) {
      expect((await gvisorWith(memory)).stderr, memory).toContain("must be at least 768Mi");
    }
    expect((await gvisorWith("8e8")).stderr).toContain("must be a quantity such as 768Mi or 1Gi");
    // A plain byte count in a values file reaches the chart as a float.
    expect((await gvisorWith(1073741824)).code).toBe(0);
    expect((await gvisorWith(536870912)).stderr).toContain("(got 536870912;");
    for (const memory of ["805306368", "0.75Gi", "1Gi", "900M"]) {
      const roomy = await render({
        ...ENABLED,
        appRuntime: {
          ...ENABLED.appRuntime,
          serverCode: { runtimeClassName: "gvisor", resources: { limits: { memory } } },
        },
      });
      expect(roomy.code, memory).toBe(0);
    }
  });

  test("network policies, your own runner token Secret and data volume", async () => {
    const { manifests, code, stderr } = await render({
      ...ENABLED,
      networkPolicy: { enabled: true },
      appRuntime: {
        ...ENABLED.appRuntime,
        gateway: { persistence: { existingClaim: "my-sites" } },
        serverCode: { runnerToken: { existingSecret: "my-runner-token" } },
      },
    });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    // The API takes the gateway's calls when its own policy is on.
    const api = find(manifests, "NetworkPolicy", "rt-opengeni-api")!;
    expect(JSON.stringify(api.spec.ingress)).toContain(
      '"app.kubernetes.io/component":"app-runtime"',
    );
    const gatewayPolicy = find(manifests, "NetworkPolicy", "rt-opengeni-app-runtime")!;
    expect(gatewayPolicy.spec.policyTypes).toEqual(["Ingress"]);
    expect(gatewayPolicy.spec.ingress[0].from[0].podSelector.matchExpressions[0].values).toEqual([
      "api",
      "worker-control",
      "worker-turns",
      "app-runtime-runner",
    ]);
    expect(find(manifests, "Secret", "rt-opengeni-app-runtime-runner-token")).toBeUndefined();
    const runner = find(manifests, "Deployment", "rt-opengeni-app-runtime-runner")!;
    expect(env(runner).APP_RUNNER_TOKEN).toBe("(secret my-runner-token/token)");
    expect(
      find(manifests, "PersistentVolumeClaim", "rt-opengeni-app-runtime-data"),
    ).toBeUndefined();
    const gateway = find(manifests, "Deployment", "rt-opengeni-app-runtime")!;
    expect(gateway.spec.template.spec.volumes[0].persistentVolumeClaim.claimName).toBe("my-sites");
    // Without the global policy switch, no gateway policy and the API's policy is unchanged.
    const off = await render(ENABLED);
    expect(find(off.manifests, "NetworkPolicy", "rt-opengeni-app-runtime")).toBeUndefined();
  });

  test("a runner token given as a value renders the same every time (offline renders, Argo CD)", async () => {
    const values = {
      ...ENABLED,
      appRuntime: {
        ...ENABLED.appRuntime,
        serverCode: { runnerToken: { value: "a-token-from-my-own-secret-store-0123" } },
      },
    };
    const [first, second] = [await render(values), await render(values)];
    const token = find(first.manifests, "Secret", "rt-opengeni-app-runtime-runner-token")!;
    expect(Buffer.from(token.data!.token!, "base64").toString()).toBe(
      "a-token-from-my-own-secret-store-0123",
    );
    const checksum = (manifests: typeof first.manifests) =>
      find(manifests, "Deployment", "rt-opengeni-app-runtime-runner")!.spec.template.metadata
        .annotations["checksum/runner-token"];
    expect(checksum(first.manifests)).toBe(checksum(second.manifests));
    const short = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, serverCode: { runnerToken: { value: "short" } } },
    });
    expect(short.stderr).toContain("runnerToken.value must be at least 32 characters");
  });
});
