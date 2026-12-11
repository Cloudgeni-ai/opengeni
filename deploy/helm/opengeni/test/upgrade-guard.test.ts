import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A `helm upgrade` that leaves out the profile values file used at install
// (for example values.single-node.example.yaml) renders without the in-cluster
// Postgres, Temporal, NATS and Garage/MinIO, and Helm would delete them. The
// chart's upgrade guard (templates/_upgrade-guard.tpl) compares the release's
// live workloads with the render and fails instead. `helm template` has no
// cluster, so the "upgrade" cases substitute the guard's one lookup with live
// workloads taken from an earlier render, as Helm would have created them.

type Manifest = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string> };
};

const CHART = resolve(import.meta.dir, "..");
const PROFILE = join(CHART, "values.single-node.example.yaml");
const LOOKUP_LINE =
  '{{- dict "Deployment" (lookup "apps/v1" "Deployment" .Release.Namespace "") "StatefulSet" (lookup "apps/v1" "StatefulSet" .Release.Namespace "") | toJson -}}';
const RELEASE = "og";
const NAMESPACE = "opengeni";
const helm = Bun.which("helm");

let root = "";
let guardedChart = "";

type Live = { Deployment: { items: unknown[] }; StatefulSet: { items: unknown[] } };

async function helmTemplate(
  chart: string,
  args: string[],
): Promise<{ manifests: Manifest[]; error: string | null }> {
  if (!helm) throw new Error("helm is required for chart render tests");
  const process = Bun.spawn([helm, "template", RELEASE, chart, "--namespace", NAMESPACE, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) return { manifests: [], error: stderr };
  const manifests = stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
  return { manifests, error: null };
}

/** Render as an upgrade of a release whose live workloads are `live`. */
async function upgrade(live: Live, args: string[]) {
  const valuesPath = join(root, `live-${crypto.randomUUID()}.json`);
  await writeFile(valuesPath, JSON.stringify({ testLiveWorkloads: live }));
  return await helmTemplate(guardedChart, [...args, "-f", valuesPath]);
}

/** The Deployments and StatefulSets a render creates, as Helm labels them live. */
function liveFrom(manifests: Manifest[], release = RELEASE, namespace = NAMESPACE): Live {
  const items = (kind: string) =>
    manifests
      .filter((manifest) => manifest.kind === kind)
      .map((manifest) => ({
        ...manifest,
        metadata: {
          ...manifest.metadata,
          annotations: {
            "meta.helm.sh/release-name": release,
            "meta.helm.sh/release-namespace": namespace,
          },
        },
      }));
  return {
    Deployment: { items: items("Deployment") },
    StatefulSet: { items: items("StatefulSet") },
  };
}

const names = (manifests: Manifest[], kind: string) =>
  manifests
    .filter((manifest) => manifest.kind === kind)
    .map((manifest) => manifest.metadata.name)
    .sort();

let profileLive: Live;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "opengeni-upgrade-guard-"));
  guardedChart = join(root, "chart");
  const tests = join(CHART, "test");
  await cp(CHART, guardedChart, {
    recursive: true,
    filter: (path) => path !== tests && !path.startsWith(`${tests}/`),
  });
  const guardPath = join(guardedChart, "templates/_upgrade-guard.tpl");
  const guard = await readFile(guardPath, "utf8");
  expect(guard).toContain(LOOKUP_LINE);
  await writeFile(
    guardPath,
    guard.replace(LOOKUP_LINE, "{{- .Values.testLiveWorkloads | default dict | toJson -}}"),
  );
  const installed = await helmTemplate(CHART, ["-f", PROFILE]);
  expect(installed.error).toBeNull();
  profileLive = liveFrom(installed.manifests);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("upgrade guard", () => {
  test("a fresh install renders the profile's core workloads", async () => {
    const empty: Live = { Deployment: { items: [] }, StatefulSet: { items: [] } };
    const { manifests, error } = await upgrade(empty, ["-f", PROFILE]);
    expect(error).toBeNull();
    expect(names(manifests, "StatefulSet")).toEqual(["og-opengeni-garage", "og-opengeni-postgres"]);
    expect(names(manifests, "Deployment")).toEqual(
      expect.arrayContaining(["og-opengeni-nats", "og-opengeni-temporal"]),
    );
    // The chart's own default (no profile) installs too.
    expect((await upgrade(empty, [])).error).toBeNull();
  });

  test("an upgrade with the same profile passes", async () => {
    const { manifests, error } = await upgrade(profileLive, [
      "-f",
      PROFILE,
      "--set",
      "web.replicaCount=1",
    ]);
    expect(error).toBeNull();
    expect(names(manifests, "StatefulSet")).toEqual(["og-opengeni-garage", "og-opengeni-postgres"]);
  });

  test("an upgrade without the profile fails and names what it would delete", async () => {
    const { error } = await upgrade(profileLive, ["--set", "web.replicaCount=1"]);
    expect(error).toContain("upgrade guard: this upgrade would delete running core workloads");
    for (const workload of [
      "StatefulSet og-opengeni-postgres (postgres.enabled is false in this render)",
      "StatefulSet og-opengeni-garage (garage.enabled is false in this render)",
      "Deployment og-opengeni-temporal (temporal.enabled is false in this render)",
      "Deployment og-opengeni-nats (nats.enabled is false in this render)",
    ]) {
      expect(error).toContain(workload);
    }
    expect(error).toContain("values.single-node.example.yaml");
    expect(error).toContain("upgradeGuard.allowRemoval={garage,nats,postgres,temporal}");
  });

  test("a component listed in allowRemoval is removed on purpose; the others stay guarded", async () => {
    const moved = await upgrade(profileLive, [
      "-f",
      PROFILE,
      "--set",
      "postgres.enabled=false",
      "--set",
      "upgradeGuard.allowRemoval={postgres}",
    ]);
    expect(moved.error).toBeNull();
    expect(names(moved.manifests, "StatefulSet")).toEqual(["og-opengeni-garage"]);

    const partial = await upgrade(profileLive, [
      "--set",
      "upgradeGuard.allowRemoval={postgres,garage}",
    ]);
    expect(partial.error).toContain("Deployment og-opengeni-temporal");
    expect(partial.error).not.toContain("og-opengeni-postgres");
    expect(partial.error).toContain("upgradeGuard.allowRemoval={nats,temporal}");

    const all = await upgrade(profileLive, [
      "--set",
      "upgradeGuard.allowRemoval={postgres,temporal,nats,garage}",
    ]);
    expect(all.error).toBeNull();
    expect(names(all.manifests, "StatefulSet")).toEqual([]);

    expect((await upgrade(profileLive, ["--set", "upgradeGuard.enabled=false"])).error).toBeNull();
  });

  test("a rename that would replace a running dependency fails", async () => {
    const { error } = await upgrade(profileLive, [
      "-f",
      PROFILE,
      "--set",
      "fullnameOverride=renamed",
    ]);
    expect(error).toContain(
      "StatefulSet og-opengeni-postgres (this render names it renamed-postgres)",
    );
  });

  test("an application drain and other releases' workloads pass", async () => {
    // The maintenance drain disables the application processes on purpose.
    const drained = await upgrade(profileLive, [
      "-f",
      PROFILE,
      "--set",
      "api.enabled=false",
      "--set",
      "worker.enabled=false",
      "--set",
      "web.enabled=false",
      "--set",
      "relay.enabled=false",
    ]);
    expect(drained.error).toBeNull();
    // Another release in the namespace, or the same names not managed by Helm.
    const installed = await helmTemplate(CHART, ["-f", PROFILE]);
    for (const live of [
      liveFrom(installed.manifests, "other"),
      liveFrom(installed.manifests, RELEASE, "elsewhere"),
    ]) {
      expect((await upgrade(live, ["--set", "web.replicaCount=1"])).error).toBeNull();
    }
  });

  test("offline renders (helm template, Argo CD) see no cluster and render as before", async () => {
    const withProfile = await helmTemplate(CHART, ["-f", PROFILE]);
    expect(withProfile.error).toBeNull();
    expect(names(withProfile.manifests, "StatefulSet")).toEqual([
      "og-opengeni-garage",
      "og-opengeni-postgres",
    ]);
    const withoutProfile = await helmTemplate(CHART, []);
    expect(withoutProfile.error).toBeNull();
    expect(names(withoutProfile.manifests, "StatefulSet")).toEqual([]);
  });
});
