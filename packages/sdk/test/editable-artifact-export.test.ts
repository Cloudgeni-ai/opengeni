import { describe, expect, test } from "bun:test";

import {
  EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS,
  EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS,
  exportEditableArtifact,
  type EditableArtifactExportClient,
} from "../src/artifacts";

type Call = { method: string; args: unknown[] };

/** A server whose export finishes after `runningPolls` status checks, or fails, as told. */
function exporter(options: { runningPolls?: number; outcome?: "succeeded" | "failed" } = {}) {
  const calls: Call[] = [];
  let polls = 0;
  let format = "docx";
  const job = (state: string) => ({
    id: "job-1",
    format,
    state,
    result: state === "succeeded" ? { mimeType: `mime/${format}` } : null,
  });
  const record =
    (method: string, answer: (args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return answer(args);
    };
  const client = {
    pinEditableArtifactVersion: record("pin", () => ({ id: "version-1" })),
    createEditableArtifactMaterialization: record("materialize", (args) => {
      format = (args[2] as { format: string }).format;
      return job("pending");
    }),
    getEditableArtifactMaterialization: record("status", () => {
      polls += 1;
      return polls <= (options.runningPolls ?? 0)
        ? job("running")
        : job(options.outcome ?? "succeeded");
    }),
    downloadEditableArtifactMaterialization: record(
      "download",
      () => new Response(new Uint8Array([1, 2, 3])),
    ),
  } as unknown as EditableArtifactExportClient;
  return { client, calls };
}

let keys = 0;
const target = (modality: string) => ({
  artifactId: "artifact-1",
  modality,
  replicaId: "replica-1",
});
const base = { newKey: () => `key-${++keys}`, wait: async () => undefined };

describe("editable artifact export", () => {
  for (const [modality, format, label] of [
    ["document", "docx", "DOCX"],
    ["spreadsheet", "xlsx", "XLSX"],
    ["presentation", "pptx", "PPTX"],
  ] as const) {
    test(`a ${modality} exports a pinned version of its saved head as ${label}`, async () => {
      const { client, calls } = exporter({ runningPolls: 2 });
      const file = await exportEditableArtifact(client, "work", target(modality), base);
      expect(file.format).toBe(format);
      expect(file.mimeType).toBe(`mime/${format}`);
      expect([...new Uint8Array(file.bytes)]).toEqual([1, 2, 3]);
      expect(calls.map((call) => call.method)).toEqual([
        "pin",
        "materialize",
        "status",
        "status",
        "status",
        "download",
      ]);
      for (const call of calls) {
        expect(call.args.slice(0, 2)).toEqual(["work", "artifact-1"]);
        expect(JSON.stringify(call.args)).toContain("replica-1");
      }
      expect(calls[0]!.args[2]).toMatchObject({ name: `${label} download` });
      expect(calls[1]!.args[2]).toMatchObject({ versionId: "version-1", format });
    });
  }

  test("another kind of artifact is refused before any request", async () => {
    const { client, calls } = exporter();
    await expect(exportEditableArtifact(client, "work", target("site"), base)).rejects.toThrow(
      "This artifact type cannot be downloaded.",
    );
    expect(calls).toEqual([]);
  });

  for (const modality of ["document", "presentation"] as const) {
    test(`a ${modality} exports as PDF when asked`, async () => {
      const { client, calls } = exporter();
      const file = await exportEditableArtifact(client, "work", target(modality), {
        ...base,
        format: "pdf",
      });
      expect(file.format).toBe("pdf");
      expect(file.mimeType).toBe("mime/pdf");
      expect(calls[0]!.args[2]).toMatchObject({ name: "PDF download" });
      expect(calls[1]!.args[2]).toMatchObject({ format: "pdf" });
    });
  }

  test("a format the artifact type has no export for is refused before any request", async () => {
    const { client, calls } = exporter();
    await expect(
      exportEditableArtifact(client, "work", target("spreadsheet"), { ...base, format: "pdf" }),
    ).rejects.toThrow("This workbook cannot be downloaded as pdf.");
    await expect(
      exportEditableArtifact(client, "work", target("document"), { ...base, format: "pptx" }),
    ).rejects.toThrow("This document cannot be downloaded as pptx.");
    expect(calls).toEqual([]);
  });

  test("a failed export says so in words, and nothing is downloaded", async () => {
    const { client, calls } = exporter({ outcome: "failed" });
    await expect(
      exportEditableArtifact(client, "work", target("presentation"), base),
    ).rejects.toThrow("Could not export this presentation.");
    expect(calls.map((call) => call.method)).not.toContain("download");
  });

  test("an export that never finishes gives up at the deadline", async () => {
    const { client, calls } = exporter({ runningPolls: Number.POSITIVE_INFINITY });
    let clock = 0;
    await expect(
      exportEditableArtifact(client, "work", target("document"), {
        ...base,
        wait: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      }),
    ).rejects.toThrow("Export is taking too long. Try again.");
    expect(clock).toBe(EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS);
    expect(calls.map((call) => call.method)).not.toContain("download");
  });

  test("a PDF, made after its Office file, gets the longer deadline", async () => {
    const { client } = exporter({ runningPolls: Number.POSITIVE_INFINITY });
    let clock = 0;
    await expect(
      exportEditableArtifact(client, "work", target("document"), {
        ...base,
        format: "pdf",
        wait: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      }),
    ).rejects.toThrow("Export is taking too long. Try again.");
    expect(clock).toBe(EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS);
  });

  test("time asleep in the background does not fail an export that finished meanwhile", async () => {
    const { client, calls } = exporter({ runningPolls: 0 });
    let clock = 0;
    const file = await exportEditableArtifact(client, "work", target("document"), {
      ...base,
      // The phone sleeps through the whole deadline during one wait.
      wait: async () => {
        clock += EDITABLE_ARTIFACT_EXPORT_DEADLINE_MS * 2;
      },
      now: () => clock,
    });
    expect(file.format).toBe("docx");
    expect(calls.map((call) => call.method)).toContain("download");
  });

  test("cancelling stops at the next step and downloads nothing", async () => {
    const { client, calls } = exporter({ runningPolls: 5 });
    const controller = new AbortController();
    await expect(
      exportEditableArtifact(client, "work", target("spreadsheet"), {
        ...base,
        signal: controller.signal,
        wait: async () => controller.abort(),
      }),
    ).rejects.toBeDefined();
    expect(calls.map((call) => call.method)).toEqual(["pin", "materialize"]);
  });
});
