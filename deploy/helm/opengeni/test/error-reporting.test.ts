import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");

type Env = { name: string; value?: string };
type Resource = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: { template?: { spec?: { containers?: Array<{ name?: string; env?: Env[] }> } } };
};

const DSN = "https://public@errors.example.com/42";

async function render(values: Record<string, unknown>): Promise<Resource[]> {
  if (!helm) throw Error("helm required for error reporting chart tests");
  const child = Bun.spawn([helm, "template", "errors-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return parseAllDocuments(stdout).map((document) => {
    // Duplicate ConfigMap keys surface as parse errors.
    expect(document.errors).toEqual([]);
    return document.toJS() as Resource;
  });
}

function configMap(resources: Resource[]): Record<string, string> {
  return resources.find(
    (item) => item?.kind === "ConfigMap" && item.metadata?.name?.endsWith("-config"),
  )!.data!;
}

function materializerEnv(resources: Resource[]): Env[] {
  const deployment = resources.find(
    (item) =>
      item?.kind === "Deployment" && item.metadata?.name?.endsWith("-artifact-materializer"),
  );
  return deployment!.spec!.template!.spec!.containers![0]!.env!;
}

describe.skipIf(!helm)("optional error reporting (observability.sentry)", () => {
  test("is off by default: nothing renders the settings", async () => {
    const resources = await render({ artifactMaterializer: { enabled: true } });
    expect(Object.keys(configMap(resources)).filter((key) => key.includes("SENTRY"))).toEqual([]);
    expect(materializerEnv(resources).some((entry) => entry.name.includes("SENTRY"))).toBe(false);
  });

  test("reaches the ConfigMap the runtime pods load and the materializer's own environment", async () => {
    const resources = await render({
      artifactMaterializer: { enabled: true },
      artifactOutboxDispatcher: { enabled: true },
      observability: { sentry: { dsn: DSN, environment: "staging" } },
    });
    expect(configMap(resources)).toMatchObject({
      OPENGENI_SENTRY_DSN: DSN,
      OPENGENI_SENTRY_ENVIRONMENT: "staging",
    });
    expect(materializerEnv(resources)).toEqual(
      expect.arrayContaining([
        { name: "OPENGENI_SENTRY_DSN", value: DSN },
        { name: "OPENGENI_SENTRY_ENVIRONMENT", value: "staging" },
      ]),
    );
    for (const name of [
      "api",
      "worker-control",
      "worker-turns",
      "web",
      "artifact-outbox-dispatcher",
    ]) {
      const deployment = resources.find(
        (item) =>
          item?.kind === "Deployment" && item.metadata?.name === `errors-test-opengeni-${name}`,
      );
      expect(JSON.stringify(deployment?.spec)).toContain(
        '"configMapRef":{"name":"errors-test-opengeni-config"}',
      );
    }
  });

  test("an explicit config value wins and is not duplicated", async () => {
    const resources = await render({
      artifactMaterializer: { enabled: true },
      config: { OPENGENI_SENTRY_DSN: "https://other@errors.example.com/7" },
      observability: { sentry: { dsn: DSN } },
    });
    expect(configMap(resources).OPENGENI_SENTRY_DSN).toBe("https://other@errors.example.com/7");
    expect(
      materializerEnv(resources).filter((entry) => entry.name === "OPENGENI_SENTRY_DSN"),
    ).toEqual([{ name: "OPENGENI_SENTRY_DSN", value: "https://other@errors.example.com/7" }]);
  });
});
