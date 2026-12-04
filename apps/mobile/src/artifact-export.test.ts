import { expect, test } from "bun:test";
import { exportEditableArtifact, type ExportClient } from "./artifact-export";

/** A server that exports straight away, recording what was asked. */
function exporter() {
  const calls: { method: string; args: unknown[] }[] = [];
  let format = "docx";
  const record =
    (method: string, answer: (args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return answer(args);
    };
  const client = {
    getEditableArtifact: record("getEditableArtifact", () => ({})),
    pinEditableArtifactVersion: record("pinEditableArtifactVersion", () => ({ id: "version-1" })),
    createEditableArtifactMaterialization: record(
      "createEditableArtifactMaterialization",
      (args) => {
        format = (args[2] as { format: string }).format;
        return { id: "job-1", format, state: "succeeded", result: { mimeType: `mime/${format}` } };
      },
    ),
    getEditableArtifactMaterialization: record("getEditableArtifactMaterialization", () => ({})),
    downloadEditableArtifactMaterialization: record(
      "downloadEditableArtifactMaterialization",
      () => new Response(new Uint8Array([1, 2, 3])),
    ),
  } as unknown as ExportClient;
  return { client, calls };
}

let keys = 0;
const ids = () => ({ replicaId: "00000000000000a1", newKey: () => `key-${++keys}` });

for (const [kind, format] of [
  ["document", "docx"],
  ["spreadsheet", "xlsx"],
  ["presentation", "pptx"],
] as const) {
  test(`a ${kind} joins as a reader, then exports as ${format.toUpperCase()}`, async () => {
    const { client, calls } = exporter();
    const file = await exportEditableArtifact(client, "work", { id: "artifact-1", kind }, ids());
    expect(file).toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: `mime/${format}`,
      extension: format,
    });
    expect(calls.map((call) => call.method)).toEqual([
      "getEditableArtifact",
      "pinEditableArtifactVersion",
      "createEditableArtifactMaterialization",
      "downloadEditableArtifactMaterialization",
    ]);
    for (const call of calls) {
      expect(call.args.slice(0, 2)).toEqual(["work", "artifact-1"]);
      expect(JSON.stringify(call.args)).toContain("00000000000000a1");
    }
  });
}

test("a cancelled download stops before asking for a version", async () => {
  const { client, calls } = exporter();
  const controller = new AbortController();
  client.getEditableArtifact = (async () => {
    controller.abort();
    return {};
  }) as unknown as ExportClient["getEditableArtifact"];
  await expect(
    exportEditableArtifact(client, "work", { id: "a", kind: "document" }, ids(), controller.signal),
  ).rejects.toBeDefined();
  expect(calls.map((call) => call.method)).toEqual([]);
});
