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
      deployment.spec.template.spec.containers[0].env as Array<{ name: string; value?: string }>
    ).map((item) => [item.name, item.value ?? "(from secret)"]),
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
      GATEWAY_SECRET: "(from secret)",
    });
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
    // No secret, no credentials: only its mode and where the gateway is.
    expect(env(runner)).toEqual({
      APP_RUNTIME_MODE: "runner",
      APP_RUNTIME_ISOLATION: "userNamespace",
      APP_RUNTIME_STALL_MS: "7000",
      GATEWAY_ADDRESS: "rt-opengeni-app-runtime.og.svc:8080",
    });
    expect(JSON.stringify(runner)).not.toContain("secret");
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
      find(sandboxed.manifests, "HorizontalPodAutoscaler", "rt-opengeni-app-runtime-runner"),
    ).toBeTruthy();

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
      env(find(sqlOnly.manifests, "Deployment", "rt-opengeni-app-runtime")!),
    ).not.toHaveProperty("APP_SERVER_RUNNER_ADDRESS");
    // An explicit config value wins over the chart's.
    expect(config(sqlOnly.manifests)).toMatchObject({
      OPENGENI_SITES_SERVER_CODE_ENABLED: "false",
      OPENGENI_SITES_LIVE_ENABLED: "false",
    });
  });

  test("refuses to render without an image tag, a Sites domain or the console origin", async () => {
    const noTag = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, image: { tag: "" } },
    });
    expect(noTag.code).not.toBe(0);
    expect(noTag.stderr).toContain("appRuntime.image.tag");
    const noDomain = await render({
      ...ENABLED,
      appRuntime: { ...ENABLED.appRuntime, sitesDomain: "" },
    });
    expect(noDomain.stderr).toContain("appRuntime.sitesDomain");
    const noOrigin = await render({ appRuntime: ENABLED.appRuntime });
    expect(noOrigin.stderr).toContain("appRuntime.appOrigin");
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
  });
});
