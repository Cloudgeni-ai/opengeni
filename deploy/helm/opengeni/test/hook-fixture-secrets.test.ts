import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { getSettings } from "@opengeni/config";
import { parseAllDocuments } from "yaml";

// Helm runs pre-install and pre-upgrade hooks before it applies the release's
// ordinary resources. A hook pod that reads an ordinary Secret or ConfigMap
// the same release adds therefore waits for it until the hook times out, so
// enabling the Garage or MinIO fixture on an existing release failed.

type Source = { name?: string };
type Container = {
  envFrom?: Array<{ configMapRef?: Source; secretRef?: Source }>;
  env?: Array<{
    name: string;
    value?: string;
    valueFrom?: {
      secretKeyRef?: Source & { key: string };
      configMapKeyRef?: Source & { key: string };
    };
  }>;
};
type Volume = {
  secret?: { secretName?: string };
  configMap?: Source;
  projected?: { sources?: Array<{ secret?: Source; configMap?: Source }> };
};
type PodSpec = { containers?: Container[]; initContainers?: Container[]; volumes?: Volume[] };
type Resource = {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  spec?: { template?: { spec?: PodSpec }; jobTemplate?: { spec: { template: { spec: PodSpec } } } };
};

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
const release = "fixture";
const key = (kind: string, name: string) => `${kind}/${name}`;
const events = (resource: Resource) =>
  resource.metadata.annotations?.["helm.sh/hook"]?.split(",").map((event) => event.trim()) ?? [];
const weight = (resource: Resource) =>
  Number(resource.metadata.annotations?.["helm.sh/hook-weight"] ?? 0);
const base = { secret: { create: true } };

async function render(values: Record<string, unknown>, upgrade: boolean) {
  if (!helm) throw new Error("helm is required for hook dependency regression tests");
  const process = Bun.spawn(
    [helm, "template", release, chart, ...(upgrade ? ["--is-upgrade"] : []), "-f", "-"],
    { stdin: new Blob([JSON.stringify(values)]), stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return parseAllDocuments(stdout)
    .map((document) => {
      expect(document.errors).toEqual([]);
      return document.toJS() as Resource | null;
    })
    .filter((resource): resource is Resource => resource !== null);
}

// Every Secret and ConfigMap a pod reads before its container can start.
function references(resource: Resource): string[] {
  const pod = resource.spec?.template?.spec ?? resource.spec?.jobTemplate?.spec.template.spec;
  if (!pod) return [];
  const found: string[] = [];
  const add = (kind: string, name?: string) => name && found.push(key(kind, name));
  for (const container of [...(pod.containers ?? []), ...(pod.initContainers ?? [])]) {
    for (const source of container.envFrom ?? []) {
      add("Secret", source.secretRef?.name);
      add("ConfigMap", source.configMapRef?.name);
    }
    for (const variable of container.env ?? []) {
      add("Secret", variable.valueFrom?.secretKeyRef?.name);
      add("ConfigMap", variable.valueFrom?.configMapKeyRef?.name);
    }
  }
  for (const volume of pod.volumes ?? []) {
    add("Secret", volume.secret?.secretName);
    add("ConfigMap", volume.configMap?.name);
    for (const source of volume.projected?.sources ?? []) {
      add("Secret", source.secret?.name);
      add("ConfigMap", source.configMap?.name);
    }
  }
  return found;
}

// Runs one hook event the way Helm does: by weight, against what already
// exists. Returns each hook pod's references that would not exist yet.
function missingBeforeHooks(resources: Resource[], event: string, live: Set<string>) {
  const existing = new Set(live);
  const missing: Record<string, string[]> = {};
  for (const resource of resources
    .filter((item) => events(item).includes(event))
    .sort((a, b) => weight(a) - weight(b))) {
    const absent = references(resource).filter((reference) => !existing.has(reference));
    if (absent.length) missing[key(resource.kind, resource.metadata.name)] = absent;
    existing.add(key(resource.kind, resource.metadata.name));
  }
  return missing;
}

const ordinary = (resources: Resource[]) =>
  new Set(
    resources
      .filter((item) => events(item).length === 0)
      .map((item) => key(item.kind, item.metadata.name)),
  );

const migrationContainer = (resources: Resource[]) =>
  resources.find(
    (item) => item.kind === "Job" && item.metadata.name === `${release}-opengeni-migrate`,
  )!.spec!.template!.spec!.containers![0]!;

// The environment a container starts with, resolved from rendered resources.
function environment(container: Container, resources: Resource[]) {
  const data = (kind: string, name: string) => {
    const resource = resources.find(
      (item) => key(item.kind, item.metadata.name) === key(kind, name),
    );
    if (!resource) throw new Error(`Missing ${kind}/${name}`);
    return resource.stringData ?? resource.data ?? {};
  };
  const env: Record<string, string> = {};
  for (const source of container.envFrom ?? []) {
    if (source.configMapRef?.name) Object.assign(env, data("ConfigMap", source.configMapRef.name));
    if (source.secretRef?.name) Object.assign(env, data("Secret", source.secretRef.name));
  }
  for (const variable of container.env ?? []) {
    const ref = variable.valueFrom?.secretKeyRef ?? variable.valueFrom?.configMapKeyRef;
    const kind = variable.valueFrom?.secretKeyRef ? "Secret" : "ConfigMap";
    const value = ref?.name ? data(kind, ref.name)[ref.key] : variable.value;
    if (value !== undefined) env[variable.name] = value;
  }
  return env;
}

for (const fixture of ["garage", "minio"] as const) {
  const secret = `Secret/${release}-opengeni-${fixture}`;

  test(`an upgrade that enables ${fixture} needs nothing the upgrade itself adds before its hooks`, async () => {
    const previous = await render(base, false);
    const incoming = await render({ ...base, [fixture]: { enabled: true } }, true);
    expect(ordinary(previous).has(secret)).toBe(false);

    expect(missingBeforeHooks(incoming, "pre-upgrade", ordinary(previous))).toEqual({});
  });

  test(`${fixture} keeps its Secret an ordinary release resource, mounted and read after hooks`, async () => {
    const resources = await render({ ...base, [fixture]: { enabled: true } }, true);
    const fixtureSecret = resources.find((item) => key(item.kind, item.metadata.name) === secret)!;

    // Releases installed earlier already own it; uninstall still removes it.
    expect(events(fixtureSecret)).toEqual([]);
    expect(fixtureSecret.metadata.annotations?.["helm.sh/resource-policy"]).toBeUndefined();
    const readers = resources
      .filter((item) => references(item).includes(secret))
      .map((item) => ({ name: item.metadata.name, events: events(item) }));
    expect(readers.map((reader) => reader.name)).toContain(`${release}-opengeni-api`);
    expect(readers.map((reader) => reader.name)).toContain(`${release}-opengeni-catalog-import`);
    for (const reader of readers) {
      expect(reader.events.filter((event) => event.startsWith("pre-"))).toEqual([]);
    }
  });

  test(`the migration Job never reads ${fixture} settings, also when it runs before install`, async () => {
    for (const hook of ["post-install,pre-upgrade", "pre-install,pre-upgrade"]) {
      const resources = await render(
        {
          ...base,
          [fixture]: { enabled: true },
          migrations: { annotations: { "helm.sh/hook": hook, "helm.sh/hook-weight": "-5" } },
        },
        false,
      );
      const names = (migrationContainer(resources).env ?? []).map((variable) => variable.name);
      expect(names.filter((name) => name.startsWith("OPENGENI_OBJECT_STORAGE_"))).toEqual([]);
      expect(missingBeforeHooks(resources, "pre-install", new Set())).toEqual({});
    }
  });

  test(`migration settings stay valid without ${fixture} credentials`, async () => {
    const resources = await render(
      {
        ...base,
        config: { OPENGENI_SANDBOX_BACKEND: "none" },
        postgres: { enabled: true },
        [fixture]: { enabled: true },
      },
      true,
    );
    const env = environment(migrationContainer(resources), resources);

    // db:assert-runtime-posture loads the full settings in this Job.
    const settings = getSettings(env);
    expect(settings.databaseUrl).toContain(`@${release}-opengeni-postgres:`);
    expect(settings.objectStorageEndpoint).toBeUndefined();
    expect(settings.objectStorageAccessKeyId).toBeUndefined();
  });
}

test("the built-in Postgres password is the only ordinary resource a pre-upgrade hook reads", async () => {
  // Migrations need the database server itself, which the release must already
  // run before an upgrade; its Secret exists with it. Everything else a hook
  // reads is created by an earlier hook in the same event or outside the chart.
  for (const fixture of ["garage", "minio"]) {
    const resources = await render(
      {
        ...base,
        postgres: { enabled: true, majorUpgrade: { enabled: true } },
        temporal: { enabled: true },
        [fixture]: { enabled: true },
        migrations: { annotations: { "helm.sh/hook": "pre-install,pre-upgrade" } },
      },
      true,
    );
    const live = ordinary(resources);
    const readsOrdinary = new Set<string>();
    for (const resource of resources.filter((item) =>
      events(item).some((event) => event === "pre-install" || event === "pre-upgrade"),
    )) {
      for (const reference of references(resource)) {
        if (live.has(reference)) readsOrdinary.add(reference);
      }
    }
    expect([...readsOrdinary]).toEqual([`Secret/${release}-opengeni-postgres`]);
  }
});
