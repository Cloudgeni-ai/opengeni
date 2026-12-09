import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");

type RenderedDocument = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: {
    template?: {
      spec?: {
        containers?: Array<{
          name?: string;
          env?: Array<{
            name: string;
            value?: string;
            valueFrom?: { secretKeyRef?: { name?: string; key?: string; optional?: boolean } };
          }>;
        }>;
      };
    };
  };
};

async function render(values: Record<string, unknown>): Promise<RenderedDocument[]> {
  if (!helm) throw Error("helm required for materializer deployed flag tests");
  const child = Bun.spawn([helm, "template", "flag-test", chart, "-f", "-"], {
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
    // Duplicate keys surface as parse errors.
    expect(document.errors).toEqual([]);
    return document.toJS() as RenderedDocument;
  });
}

async function configMap(values: Record<string, unknown>): Promise<Record<string, string>> {
  const map = (await render(values)).find(
    (item) => item?.kind === "ConfigMap" && item.metadata?.name?.endsWith("-config"),
  );
  return map!.data!;
}

async function controlWorkerEnv(values: Record<string, unknown>) {
  const deployment = (await render(values)).find(
    (item) => item?.kind === "Deployment" && item.metadata?.name?.endsWith("-worker-control"),
  );
  return deployment!.spec!.template!.spec!.containers!.find((c) => c.name === "worker")!.env!;
}

describe("API/worker materializer deployment fact", () => {
  test("follows artifactMaterializer.enabled", async () => {
    expect((await configMap({}))["OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED"]).toBe("false");
    expect(
      (await configMap({ artifactMaterializer: { enabled: true } }))[
        "OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED"
      ],
    ).toBe("true");
  });

  test("an explicit config value wins and is not duplicated", async () => {
    const data = await configMap({
      config: { OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED: "true" },
    });
    expect(data["OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED"]).toBe("true");
  });
});

describe("PDF conversion deployment fact", () => {
  test("follows the materializer and the workers, and an explicit value wins", async () => {
    expect((await configMap({}))["OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED"]).toBe("false");
    expect(
      (await configMap({ artifactMaterializer: { enabled: true } }))[
        "OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED"
      ],
    ).toBe("true");
    expect(
      (await configMap({ artifactMaterializer: { enabled: true }, worker: { enabled: false } }))[
        "OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED"
      ],
    ).toBe("false");
    expect(
      (
        await configMap({
          artifactMaterializer: { enabled: true },
          config: { OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED: "false" },
        })
      )["OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED"],
    ).toBe("false");
  });

  test("gives control workers the materializer's database login only while PDF conversion is on", async () => {
    const name = "OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL";
    expect((await controlWorkerEnv({})).some((entry) => entry.name === name)).toBe(false);
    const entry = (
      await controlWorkerEnv({
        artifactMaterializer: { enabled: true, credentialsSecret: "artifact-credentials" },
      })
    ).find((candidate) => candidate.name === name);
    expect(entry?.valueFrom?.secretKeyRef).toEqual({
      name: "artifact-credentials",
      key: name,
      optional: true,
    });
    for (const off of ["false", "0", " Off "]) {
      const env = await controlWorkerEnv({
        artifactMaterializer: { enabled: true },
        config: { OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED: off },
      });
      expect(env.some((candidate) => candidate.name === name)).toBe(false);
    }
    const explicitlyOn = await controlWorkerEnv({
      artifactMaterializer: { enabled: true },
      config: { OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED: "yes" },
    });
    expect(explicitlyOn.some((candidate) => candidate.name === name)).toBe(true);
  });
});
