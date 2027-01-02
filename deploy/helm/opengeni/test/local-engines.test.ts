import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { testTool } from "./queue-demand-tooling";

const chart = resolve(import.meta.dir, "..");
const digest = `sha256:${"a".repeat(64)}`;

async function render(...args: string[]) {
  const output = execFileSync(
    await testTool("helm"),
    ["template", "fixture", chart, "--namespace", "fixture", ...args],
    { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return output
    .split(/^---\s*$/mu)
    .map((document) => Bun.YAML.parse(document) as any)
    .filter((manifest) => manifest?.kind);
}
const on = ["--set", "localEngines.enabled=true"];
const pinned = [...on, "--set", `localEngines.image.digest=${digest}`];
const ours = (manifests: any[]) =>
  manifests.filter((entry) => entry.metadata.name === "fixture-opengeni-local-engines");
const config = (manifests: any[]) =>
  manifests.find((entry) => entry.metadata.name === "fixture-opengeni-config").data;

test("is absent by default and needs a pinned image", async () => {
  const manifests = await render();
  expect(ours(manifests)).toEqual([]);
  expect(config(manifests).OPENGENI_LOCAL_ENGINES_URL).toBeUndefined();
  await expect(render(...on)).rejects.toThrow("localEngines.image.digest");
});

test("runs one locked-down pod that only the API and every worker can reach", async () => {
  const manifests = await render(...pinned);
  const [deployment, service, policy] = ["Deployment", "Service", "NetworkPolicy"].map((kind) =>
    ours(manifests).find((entry) => entry.kind === kind),
  );
  expect(deployment.spec.replicas).toBe(1);
  expect(deployment.spec.strategy.type).toBe("Recreate");
  const pod = deployment.spec.template.spec;
  expect(pod.automountServiceAccountToken).toBe(false);
  expect(pod.containers[0].image).toEndWith(`@${digest}`);
  expect(pod.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
  expect(service.spec.type).toBe("ClusterIP");
  expect(config(manifests).OPENGENI_LOCAL_ENGINES_URL).toBe(
    "http://fixture-opengeni-local-engines:4021/v1",
  );
  const [source] = policy.spec.ingress[0].from;
  const allowed = source.podSelector.matchExpressions[0].values;
  // Every pod that runs the API or a worker carries an admitted component.
  const callers = manifests
    .filter(
      (entry) => entry.kind === "Deployment" && /-(api|worker\S*)$/u.test(entry.metadata.name),
    )
    .map((entry) => entry.spec.template.metadata.labels["app.kubernetes.io/component"]);
  expect(callers).toContain("api");
  expect(callers.length).toBeGreaterThan(1);
  for (const component of callers) expect(allowed).toContain(component);
});

test("shares the chats among as many processes as the installation asks for", async () => {
  const processes = async (...args: string[]) =>
    ours(await render(...pinned, ...args))
      .find((entry) => entry.kind === "Deployment")
      .spec.template.spec.containers[0].env.find(
        (entry: { name: string }) => entry.name === "LOCAL_CHAT_PROCESSES",
      ).value;
  expect(await processes()).toBe("1");
  expect(await processes("--set", "localEngines.processes=6")).toBe("6");
});
