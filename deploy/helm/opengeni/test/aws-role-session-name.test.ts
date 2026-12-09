import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");

type Resource = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: {
    template?: {
      spec?: { containers?: { name: string; env?: { name: string; value?: string }[] }[] };
    };
  };
};

async function render(
  values: Record<string, unknown>,
): Promise<{ code: number; stderr: string; resources: Resource[] }> {
  if (!helm) throw Error("helm required for AWS role session name tests");
  const child = Bun.spawn([helm, "template", "aws-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const resources = code === 0 ? parseAllDocuments(stdout).map((d) => d.toJS() as Resource) : [];
  return { code, stderr, resources };
}

function configMap(resources: Resource[]): Record<string, string> {
  return resources.find(
    (item) => item?.kind === "ConfigMap" && item.metadata?.name === "aws-test-opengeni-config",
  )!.data!;
}

function materializerEnv(resources: Resource[]): { name: string; value?: string }[] {
  const deployment = resources.find(
    (item) =>
      item?.kind === "Deployment" && item.metadata?.name?.endsWith("-artifact-materializer"),
  )!;
  return deployment.spec!.template!.spec!.containers!.find(
    (container) => container.name === "artifact-materializer",
  )!.env!;
}

describe("AWS role session name for the pod role", () => {
  test("defaults to the release's full name for the app pods and the materializer", async () => {
    const { code, stderr, resources } = await render({ artifactMaterializer: { enabled: true } });
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(configMap(resources)["AWS_ROLE_SESSION_NAME"]).toBe("aws-test-opengeni");
    expect(materializerEnv(resources)).toContainEqual({
      name: "AWS_ROLE_SESSION_NAME",
      value: "aws-test-opengeni",
    });
  });

  test("config.AWS_ROLE_SESSION_NAME overrides it", async () => {
    const { code, resources } = await render({
      artifactMaterializer: { enabled: true },
      config: { AWS_ROLE_SESSION_NAME: "opengeni-pods" },
    });
    expect(code).toBe(0);
    expect(configMap(resources)["AWS_ROLE_SESSION_NAME"]).toBe("opengeni-pods");
    expect(materializerEnv(resources)).toContainEqual({
      name: "AWS_ROLE_SESSION_NAME",
      value: "opengeni-pods",
    });
  });

  test('"" leaves it unset rather than sending STS an empty name', async () => {
    const { code, resources } = await render({
      artifactMaterializer: { enabled: true },
      config: { AWS_ROLE_SESSION_NAME: "" },
    });
    expect(code).toBe(0);
    expect(configMap(resources)).not.toHaveProperty("AWS_ROLE_SESSION_NAME");
    expect(materializerEnv(resources).map((entry) => entry.name)).not.toContain(
      "AWS_ROLE_SESSION_NAME",
    );
  });

  test("a name STS would refuse fails the render with the setting to fix", async () => {
    const { code, stderr } = await render({ config: { AWS_ROLE_SESSION_NAME: "has space" } });
    expect(code).not.toBe(0);
    expect(stderr).toContain("config.AWS_ROLE_SESSION_NAME must be 2 to 64");
  });

  test("a one-character full name still renders, with an STS-valid derived name", async () => {
    const { code, stderr, resources } = await render({ fullnameOverride: "x" });
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const config = resources.find(
      (item) => item?.kind === "ConfigMap" && item.metadata?.name === "x-config",
    )!.data!;
    expect(config["AWS_ROLE_SESSION_NAME"]).toBe("opengeni-x");
  });
});
