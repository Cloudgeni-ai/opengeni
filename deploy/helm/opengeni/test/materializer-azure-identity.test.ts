import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");
type Env = { name: string; value?: string; valueFrom?: { secretKeyRef?: { key: string } } };
type Deployment = {
  kind: string;
  metadata: { name: string };
  spec: { template: { spec: { containers: Array<{ env: Env[] }> } } };
};

async function materializerEnv(config: Record<string, string>): Promise<Env[]> {
  if (!helm) throw Error("helm required for materializer Azure identity tests");
  const child = Bun.spawn([helm, "template", "identity-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify({ artifactMaterializer: { enabled: true }, config })]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const deployment = parseAllDocuments(stdout)
    .map((document) => document.toJS() as Deployment | null)
    .find(
      (resource) =>
        resource?.kind === "Deployment" &&
        resource.metadata.name.endsWith("-artifact-materializer"),
    );
  return deployment!.spec.template.spec.containers[0]!.env;
}

describe("artifact materializer Azure Blob sign-in", () => {
  test("receives the keyless sign-in and a configured account name", async () => {
    const env = await materializerEnv({
      OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
      OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "deployment_identity",
      OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME: "synthetic",
    });
    const byName = new Map(env.map((entry) => [entry.name, entry]));
    expect(byName.get("OPENGENI_OBJECT_STORAGE_AZURE_AUTH")?.value).toBe("deployment_identity");
    expect(byName.get("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME")).toEqual({
      name: "OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME",
      value: "synthetic",
    });
    expect(
      env.filter((entry) => entry.name === "OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME"),
    ).toHaveLength(1);
  });

  test("keeps reading the account name from the credentials Secret otherwise", async () => {
    const env = await materializerEnv({ OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob" });
    const accountName = env.find(
      (entry) => entry.name === "OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME",
    );
    expect(accountName?.valueFrom?.secretKeyRef?.key).toBe(
      "OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME",
    );
    expect(env.some((entry) => entry.name === "OPENGENI_OBJECT_STORAGE_AZURE_AUTH")).toBe(false);
  });
});
