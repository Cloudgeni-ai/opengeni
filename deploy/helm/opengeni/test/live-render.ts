import { expect } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// `helm template` has no cluster, so `lookup` returns nothing. Chart tests that
// depend on the live release substitute its two lookups (the live NATS client
// Deployments and the runtime Secret's key names) with fixtures.

export const CHART = resolve(import.meta.dir, "..");

export interface Live {
  workloads?: Record<string, unknown>[];
  secretKeys?: string[];
}

function replaceDefine(helpers: string, name: string, body: string): string {
  const start = helpers.indexOf(`{{- define "${name}" -}}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = helpers.indexOf("\n{{/*", start);
  return `${helpers.slice(0, start)}{{- define "${name}" -}}\n${body}\n{{- end -}}\n${helpers.slice(next)}`;
}

/** Runs `helm template` on a copy of `chart` whose live lookups return `live`. */
export async function helmTemplate(args: string[], live: Live = {}, chart: string = CHART) {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const root = await mkdtemp(join(tmpdir(), "opengeni-live-render-"));
  try {
    const copy = join(root, "chart");
    const tests = join(chart, "test");
    await cp(chart, copy, {
      recursive: true,
      filter: (path) => path !== tests && !path.startsWith(`${tests}/`),
    });
    const helpersPath = join(copy, "templates/_helpers.tpl");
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
    const process = Bun.spawn([helm, "template", "t", copy, ...args, "-f", valuesPath], {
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

export function parseManifests<T extends { kind: string }>(stdout: string): T[] {
  return stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as T)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}
