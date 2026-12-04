import { expect, test } from "bun:test";
import { EXPORT_DEADLINE_MS, exportEditableArtifact, type ExportClient } from "./artifact-export";

type Call = { method: string; args: unknown[] };

/** A server that exports after `runningPolls` polls, or fails, as told. */
function exporter(options: { runningPolls?: number; outcome?: "succeeded" | "failed" } = {}) {
  const calls: Call[] = [];
  let polls = 0;
  const job = (state: string, format = "docx") => ({
    id: "job-1",
    format,
    state,
    result:
      state === "succeeded"
        ? { id: "r", mimeType: `mime/${format}`, byteSize: 3, contentHash: "h" }
        : null,
  });
  let requestedFormat = "docx";
  const client = {
    getEditableArtifact: async (...args: unknown[]) => {
      calls.push({ method: "getEditableArtifact", args });
      return {};
    },
    pinEditableArtifactVersion: async (...args: unknown[]) => {
      calls.push({ method: "pinEditableArtifactVersion", args });
      return { id: "version-1" };
    },
    createEditableArtifactMaterialization: async (...args: unknown[]) => {
      calls.push({ method: "createEditableArtifactMaterialization", args });
      requestedFormat = (args[2] as { format: string }).format;
      return job("pending", requestedFormat);
    },
    getEditableArtifactMaterialization: async (...args: unknown[]) => {
      calls.push({ method: "getEditableArtifactMaterialization", args });
      polls += 1;
      if (polls <= (options.runningPolls ?? 0)) return job("running", requestedFormat);
      return job(options.outcome ?? "succeeded", requestedFormat);
    },
    downloadEditableArtifactMaterialization: async (...args: unknown[]) => {
      calls.push({ method: "downloadEditableArtifactMaterialization", args });
      return new Response(new Uint8Array([1, 2, 3]));
    },
  } as unknown as ExportClient;
  return { client, calls };
}

let keys = 0;
const ids = () => ({ replicaId: "00000000000000a1", newKey: () => `key-${++keys}` });
const noWait = async () => undefined;

for (const [kind, format, label] of [
  ["document", "docx", "DOCX"],
  ["spreadsheet", "xlsx", "XLSX"],
  ["presentation", "pptx", "PPTX"],
] as const) {
  test(`a ${kind} exports as ${label}, from a pinned version of the saved head`, async () => {
    const { client, calls } = exporter({ runningPolls: 2 });
    const file = await exportEditableArtifact(
      client,
      "work",
      { id: "artifact-1", kind },
      ids(),
      noWait,
    );
    expect(file.extension).toBe(format);
    expect(file.mimeType).toBe(`mime/${format}`);
    expect([...file.bytes]).toEqual([1, 2, 3]);
    expect(calls.map((call) => call.method)).toEqual([
      "getEditableArtifact",
      "pinEditableArtifactVersion",
      "createEditableArtifactMaterialization",
      "getEditableArtifactMaterialization",
      "getEditableArtifactMaterialization",
      "getEditableArtifactMaterialization",
      "downloadEditableArtifactMaterialization",
    ]);
    // Every request is the same reader, on this workspace and artifact.
    for (const call of calls) {
      expect(call.args.slice(0, 2)).toEqual(["work", "artifact-1"]);
      expect(JSON.stringify(call.args)).toContain("00000000000000a1");
    }
    expect(calls[1]!.args[2]).toMatchObject({ name: `${label} download` });
    expect(calls[2]!.args[2]).toMatchObject({ versionId: "version-1", format });
  });
}

test("a failed export says so in words, and nothing is downloaded", async () => {
  const { client, calls } = exporter({ outcome: "failed" });
  await expect(
    exportEditableArtifact(client, "work", { id: "a", kind: "presentation" }, ids(), noWait),
  ).rejects.toThrow("Couldn't export this presentation.");
  expect(calls.map((call) => call.method)).not.toContain("downloadEditableArtifactMaterialization");
});

test("an export that never finishes gives up at the deadline", async () => {
  const { client, calls } = exporter({ runningPolls: Number.POSITIVE_INFINITY });
  let clock = 0;
  const tick = async (ms: number) => {
    clock += ms;
  };
  await expect(
    exportEditableArtifact(client, "work", { id: "a", kind: "document" }, ids(), tick, () => clock),
  ).rejects.toThrow("Export is taking too long. Try again.");
  expect(clock).toBe(EXPORT_DEADLINE_MS);
  expect(calls.map((call) => call.method)).not.toContain("downloadEditableArtifactMaterialization");
});
