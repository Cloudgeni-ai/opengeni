import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
type Resource = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string> };
  data?: Record<string, string>;
  spec?: {
    template?: {
      spec: { containers: Array<{ envFrom?: Array<{ configMapRef?: { name: string } }> }> };
    };
  };
};

async function render(values: Record<string, unknown> = {}) {
  if (!helm) throw new Error("helm is required for native memory tests");
  const child = Bun.spawn([helm, "template", "native-memory", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(err);
  return parseAllDocuments(out).map((document) => document.toJS() as Resource);
}

describe("native memory settings", () => {
  test.skipIf(!helm)("turn workers and the API give freed native memory back", async () => {
    const resources = await render();
    const config = resources.find(
      (resource) => resource.kind === "ConfigMap" && resource.data?.MALLOC_TRIM_THRESHOLD_,
    )!;
    // The C library reads plain byte counts; YAML must not turn them into 5.24288e+05.
    expect(config.data).toMatchObject({
      MALLOC_MMAP_THRESHOLD_: "524288",
      MALLOC_TRIM_THRESHOLD_: "1048576",
    });
    for (const component of ["worker-turns", "api"]) {
      const deployment = resources.find(
        (resource) =>
          resource.kind === "Deployment" && resource.metadata.name.endsWith(`-${component}`),
      )!;
      const sources = deployment.spec!.template!.spec.containers.flatMap(
        (container) => container.envFrom ?? [],
      );
      expect(sources).toContainEqual({ configMapRef: { name: config.metadata.name } });
    }
  });

  test.skipIf(!helm)("null restores the C library's defaults", async () => {
    const resources = await render({
      config: { MALLOC_MMAP_THRESHOLD_: null, MALLOC_TRIM_THRESHOLD_: null },
    });
    const keys = resources.flatMap((resource) => Object.keys(resource.data ?? {}));
    expect(keys.filter((key) => key.startsWith("MALLOC_"))).toEqual([]);
  });
});
