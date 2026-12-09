import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

// The public Skill source and remote image switches are ordinary `config:`
// entries. Defaults stay unset so the runtime's own defaults (both on) apply;
// an operator who sets them gets them in the shared ConfigMap the API and the
// workers read.

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
const SWITCHES = [
  "OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED",
  "OPENGENI_REMOTE_IMAGE_FETCH_ENABLED",
] as const;
type Resource = { kind: string; metadata: { name: string }; data?: Record<string, string> };

async function configMap(values: Record<string, unknown> = {}) {
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn([helm, "template", "fetch-test", chart, "-f", "-"], {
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
  const resources = parseAllDocuments(out).map((document) => document.toJS() as Resource | null);
  const config = resources.find(
    (resource) => resource?.kind === "ConfigMap" && resource.metadata.name.endsWith("-config"),
  );
  if (!config?.data) throw new Error("the chart rendered no runtime ConfigMap");
  return config.data;
}

describe("public Skill source and remote image settings in the chart", () => {
  test.skipIf(!helm)("are left to the runtime defaults unless set", async () => {
    const data = await configMap();
    for (const name of SWITCHES) expect(data).not.toHaveProperty(name);
  });

  test.skipIf(!helm)("reach the runtime ConfigMap when an operator turns them off", async () => {
    const data = await configMap({
      config: Object.fromEntries(SWITCHES.map((name) => [name, "false"])),
    });
    for (const name of SWITCHES) expect(data[name]).toBe("false");
  });
});
