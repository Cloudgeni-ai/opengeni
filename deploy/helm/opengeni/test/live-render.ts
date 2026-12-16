import { expect } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// `helm template` has no cluster, so `lookup` returns nothing. Chart tests that
// depend on the live release substitute its lookups (the live NATS client
// Deployments and their pods, the key names of live Secrets, and whether its
// ConfigMap enforces control signatures) with fixtures.

export const CHART = resolve(import.meta.dir, "..");

export interface Live {
  workloads?: Record<string, unknown>[];
  /** Live pods of the NATS client Deployments; defaults to none. */
  pods?: Record<string, unknown>[];
  /** Key names of the runtime Secret. */
  secretKeys?: string[];
  /** Key names of other live Secrets, by name. */
  secrets?: Record<string, string[]>;
  /** The live ConfigMap tells agents to refuse unsigned control requests. */
  controlSignaturesEnforced?: boolean;
  /** Keys of live Secrets and ConfigMaps, by "<Kind>/<name>", as plain values. */
  objects?: Record<string, Record<string, string>>;
}

/** Replaces a helper's body; a chart without it (an older chart) is left as is. */
function replaceDefine(helpers: string, name: string, body: string): string {
  const start = helpers.indexOf(`{{- define "${name}" -}}`);
  if (start < 0) return helpers;
  const next = helpers.indexOf("\n{{/*", start);
  expect(next).toBeGreaterThan(start);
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
    if (chart === CHART) {
      for (const name of [
        "natsLiveWorkloads",
        "natsLivePods",
        "liveSecretKeys",
        "liveControlSignaturesEnforced",
        "liveObjectKey",
      ]) {
        expect(helpers).toContain(`{{- define "opengeni.${name}" -}}`);
      }
    }
    helpers = replaceDefine(
      helpers,
      "opengeni.natsLiveWorkloads",
      "{{- .Values.testNatsLiveWorkloads | default list | toJson -}}",
    );
    helpers = replaceDefine(
      helpers,
      "opengeni.natsLivePods",
      "{{- .Values.testNatsLivePods | default list | toJson -}}",
    );
    helpers = replaceDefine(
      helpers,
      "opengeni.liveControlSignaturesEnforced",
      "{{- if .Values.testLiveControlSignaturesEnforced -}}true{{- end -}}",
    );
    helpers = replaceDefine(
      helpers,
      "opengeni.liveObjectKey",
      [
        "{{- $objects := .root.Values.testLiveObjects | default dict -}}",
        '{{- $name := printf "%s/%s" .kind .name -}}',
        "{{- $data := index $objects $name | default dict -}}",
        '{{- if hasKey $data .key -}}{{- dict "found" true "exists" true "value" (index $data .key) | toJson -}}',
        '{{- else -}}{{- dict "found" false "exists" (hasKey $objects $name) | toJson -}}{{- end -}}',
      ].join("\n"),
    );
    helpers = replaceDefine(
      helpers,
      "opengeni.liveSecretKeys",
      [
        "{{- $keys := index (.root.Values.testSecretKeys | default dict) .name | default list -}}",
        '{{- if and (eq .name (include "opengeni.secretName" .root)) (kindIs "slice" .root.Values.testRuntimeSecretKeys) -}}',
        "{{- $keys = .root.Values.testRuntimeSecretKeys -}}",
        "{{- end -}}",
        "{{- $keys | toJson -}}",
      ].join("\n"),
    );
    // Charts from before liveSecretKeys looked up only the runtime Secret.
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
        testNatsLivePods: live.pods ?? [],
        testRuntimeSecretKeys: live.secretKeys ?? null,
        testSecretKeys: live.secrets ?? {},
        testLiveControlSignaturesEnforced: live.controlSignaturesEnforced ?? false,
        testLiveObjects: live.objects ?? {},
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
