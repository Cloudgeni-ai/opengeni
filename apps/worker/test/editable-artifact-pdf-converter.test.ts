import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import {
  EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC,
  editableArtifactPdfConversionOptions,
} from "@opengeni/core/editable-artifacts";
import {
  EditableArtifactMaterializationPersistenceError,
  type ClaimedEditableArtifactConversion,
  type EditableArtifactConversionRepository,
} from "@opengeni/db";
import { BoundedObjectReadError, type BoundedObjectReadPort } from "@opengeni/storage";

import { assertSelfContainedOfficeFile } from "../src/editable-artifact-materializer-storage";
import {
  EDITABLE_ARTIFACT_PDF_CONVERTER_MEMORY_BYTES,
  EditableArtifactPdfConversionError,
  EditableArtifactPdfConverter,
  createLibreOfficePdfConverter,
  libreOfficePdfConversionAvailable,
  type OfficePdfConverterPort,
} from "../src/editable-artifact-pdf-converter";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const SCOPE = Object.freeze({
  accountId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000002",
});
const HASH = (label: string) => `sha256:${createHash("sha256").update(label).digest("hex")}`;
const FAKE_PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

const temporaryRoots: string[] = [];
afterAll(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("editable artifact PDF converter", () => {
  test("converts the verified source export and settles the PDF job", async () => {
    const harness = await setup();
    const outcome = await harness.converter.runOnce(new AbortController().signal);

    expect(outcome).toBe("succeeded");
    expect(harness.converted).toEqual([{ format: "docx", bytes: harness.sourceBytes }]);
    expect(harness.store.failed).toEqual([]);
    expect(harness.store.succeeded).toHaveLength(1);
    const settled = harness.store.succeeded[0]!;
    expect(settled).toMatchObject({
      jobId: harness.job.jobId,
      attemptCount: 1,
      mimeType: "application/pdf",
      byteSize: FAKE_PDF.byteLength,
      contentHash: hashBytes(FAKE_PDF),
    });
    expect(harness.objects.writes).toEqual([
      { contentType: "application/pdf", bytes: Array.from(FAKE_PDF) },
    ]);
    // Deterministic ids: a retried attempt settles to the same result row.
    const again = await setup();
    await again.converter.runOnce(new AbortController().signal);
    expect(again.store.succeeded[0]!.resultId).toBe(settled.resultId);
    expect(again.store.succeeded[0]!.blobRefId).toBe(settled.blobRefId);
    expect(await harness.leftovers()).toEqual([]);
  });

  test("converts a presentation's PPTX export", async () => {
    const harness = await setup({ modality: "presentation" });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("succeeded");
    expect(harness.converted.map((entry) => entry.format)).toEqual(["pptx"]);
  });

  test("fails at once with the source's error when the source export failed", async () => {
    const harness = await setup({
      source: { state: "failed", errorCode: "document_too_large", result: null },
    });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["document_too_large"]);
    expect(harness.converted).toEqual([]);
  });

  test.each([
    ["a missing source job", (job: MutableJob) => void (job.source = null)],
    [
      "a source from another snapshot",
      (job: MutableJob) => void (job.source!.stateHash = HASH("x")),
    ],
    ["a source of another format", (job: MutableJob) => void (job.source!.format = "pptx")],
    ["a source with another kernel", (job: MutableJob) => void (job.source!.kernelVersion = "k2")],
    [
      "options naming another export",
      (job: MutableJob) => void (job.source!.optionsHash = HASH("other")),
    ],
    [
      "a source result of another type",
      (job: MutableJob) => void (job.source!.result!.mimeType = PPTX_MIME),
    ],
  ])("fails %s as an invalid manifest without converting", async (_name, mutate) => {
    const harness = await setup({ mutate });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["invalid_job_manifest"]);
    expect(harness.converted).toEqual([]);
  });

  test("refuses a source export over the source cap before downloading", async () => {
    const harness = await setup({ maxSourceBytes: 64 });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["source_size_limit"]);
    expect(harness.objects.opens).toBe(0);
  });

  test("fails a source whose bytes differ from the recorded hash", async () => {
    const harness = await setup({ storedBytes: officePackage("docx", { tampered: true }) });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual([
      "source_identity_mismatch",
    ]);
    expect(harness.converted).toEqual([]);
    expect(await harness.leftovers()).toEqual([]);
  });

  test("refuses a source with an external relationship before LibreOffice sees it", async () => {
    const harness = await setup({ sourceBytes: officePackage("docx", { external: "External" }) });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["source_rejected"]);
    expect(harness.converted).toEqual([]);
  });

  test.each([["conversion_failed"], ["conversion_timeout"], ["output_size_limit"]] as const)(
    "fails %s permanently and cleans up",
    async (code) => {
      const harness = await setup({
        convert: async () => {
          throw new EditableArtifactPdfConversionError(code);
        },
      });
      expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
      expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual([code]);
      expect(harness.objects.writes).toEqual([]);
      expect(await harness.leftovers()).toEqual([]);
    },
  );

  test("fails output that is not a framed PDF", async () => {
    const harness = await setup({ pdfBytes: new TextEncoder().encode("not a pdf, just text") });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["conversion_failed"]);
    expect(harness.objects.writes).toEqual([]);
  });

  test("fails output over the output cap", async () => {
    const harness = await setup({ maxOutputBytes: 32 });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(harness.store.failed.map((entry) => entry.errorCode)).toEqual(["output_size_limit"]);
  });

  test("leaves infrastructure failures to a bounded number of retries", async () => {
    const harness = await setup({ readFailure: new BoundedObjectReadError("backend_failure") });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("retry_deferred");
    expect(harness.store.failed).toEqual([]);
    expect(harness.store.succeeded).toEqual([]);
    expect(await harness.leftovers()).toEqual([]);

    const exhausted = await setup({
      attemptCount: 11,
      readFailure: new BoundedObjectReadError("backend_failure"),
    });
    expect(await exhausted.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(exhausted.store.failed.map((entry) => entry.errorCode)).toEqual(["retry_exhausted"]);
    expect(exhausted.objects.opens).toBe(0);
  });

  test("defers a newer release's conversion codec and fails it only after maxAttempts", async () => {
    const deferred = await setup({ mutate: (job) => void (job.codecVersion = "2") });
    expect(await deferred.converter.runOnce(new AbortController().signal)).toBe("retry_deferred");
    expect(deferred.store.failed).toEqual([]);
    expect(deferred.converted).toEqual([]);

    const exhausted = await setup({
      attemptCount: 11,
      mutate: (job) => void (job.codecVersion = "2"),
    });
    expect(await exhausted.converter.runOnce(new AbortController().signal)).toBe("failed");
    expect(exhausted.store.failed.map((entry) => entry.errorCode)).toEqual(["retry_exhausted"]);
  });

  test("stops without settling when its lease is fenced", async () => {
    const harness = await setup({
      succeedFailure: new EditableArtifactMaterializationPersistenceError("lease_fenced", "fenced"),
    });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("lease_lost");
    expect(harness.store.failed).toEqual([]);
    expect(await harness.leftovers()).toEqual([]);
  });

  test("cancels the conversion on shutdown without settling", async () => {
    const controller = new AbortController();
    const harness = await setup({
      convert: async (input) => {
        controller.abort();
        expect(input.signal.aborted).toBe(true);
        throw new DOMException("aborted", "AbortError");
      },
    });
    expect(await harness.converter.runOnce(controller.signal)).toBe("cancelled");
    expect(harness.store.failed).toEqual([]);
    expect(harness.store.succeeded).toEqual([]);
    expect(await harness.leftovers()).toEqual([]);
  });

  test("backs off after a claim failure and idles when nothing is due", async () => {
    const harness = await setup({ claimFailure: new Error("database down") });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("claim_failed");
    const idle = await setup({ empty: true });
    expect(await idle.converter.runOnce(new AbortController().signal)).toBe("idle");
  });

  test("removes work directories a killed earlier process left behind, and only those", async () => {
    const harness = await setup({ empty: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const [name, stale] of [
      ["opengeni-artifact-pdf-crashed", true],
      ["opengeni-artifact-pdf-running", false],
      ["someone-elses-directory", true],
    ] as const) {
      const path = join(harness.temporaryRoot, name);
      await mkdir(join(path, "profile"), { recursive: true });
      if (stale) await utimes(path, old, old);
    }
    await harness.converter.run(new AbortController().signal);
    expect((await harness.leftovers()).sort()).toEqual([
      "opengeni-artifact-pdf-running",
      "someone-elses-directory",
    ]);
  });

  test("holds LibreOffice's memory from the worker's budget for the conversion only", async () => {
    const events: string[] = [];
    const harness = await setup({
      memory: {
        async take(bytes) {
          events.push(`take ${bytes}`);
          return () => events.push("release");
        },
      },
      convert: async (input) => {
        events.push("convert");
        const path = join(input.workDirectory, "out.pdf");
        await writeFile(path, FAKE_PDF);
        return path;
      },
    });
    expect(await harness.converter.runOnce(new AbortController().signal)).toBe("succeeded");
    expect(events).toEqual([
      `take ${EDITABLE_ARTIFACT_PDF_CONVERTER_MEMORY_BYTES}`,
      "convert",
      "release",
    ]);
  });

  test("stops waiting for memory on shutdown without settling", async () => {
    const controller = new AbortController();
    const harness = await setup({
      memory: {
        take: (_bytes, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            controller.abort();
          }),
      },
    });
    expect(await harness.converter.runOnce(controller.signal)).toBe("cancelled");
    expect(harness.converted).toEqual([]);
    expect(harness.store.failed).toEqual([]);
    expect(harness.store.succeeded).toEqual([]);
    expect(await harness.leftovers()).toEqual([]);
  });
});

describe("self-contained Office source check", () => {
  test("accepts internal relationships and refuses every other target mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-test-"));
    try {
      const check = async (bytes: Uint8Array, format: "docx" | "pptx" = "docx") => {
        const path = join(directory, `source-${Math.random().toString(16).slice(2)}.${format}`);
        await writeFile(path, bytes);
        return await assertSelfContainedOfficeFile(path, bytes.byteLength, format).then(
          () => "ok",
          () => "refused",
        );
      };
      expect(await check(officePackage("docx"))).toBe("ok");
      expect(await check(officePackage("pptx"), "pptx")).toBe("ok");
      expect(await check(officePackage("docx", { deflate: true }))).toBe("ok");
      expect(await check(officePackage("docx", { external: "Internal" }))).toBe("ok");
      for (const mode of ["External", "external", "&#69;xternal", " Internal", "internal"]) {
        expect(await check(officePackage("docx", { external: mode }))).toBe("refused");
        expect(await check(officePackage("docx", { external: mode, deflate: true }))).toBe(
          "refused",
        );
      }
      expect(await check(officePackage("docx", { rawTargetMode: "TargetMode = 'External'" }))).toBe(
        "refused",
      );
      expect(await check(officePackage("docx", { rawTargetMode: 'TARGETMODE="External"' }))).toBe(
        "refused",
      );
      // A relationship part is found whatever the case of its folder name.
      expect(
        await check(officePackage("docx", { external: "External", relsName: "_RELS/.rels" })),
      ).toBe("refused");
      // A presentation is not a document: the modality's root part is required.
      expect(await check(officePackage("pptx"), "docx" as const)).toBe("refused");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const sofficeAvailable = await libreOfficePdfConversionAvailable();
const limitsAvailable = existsSync("/usr/bin/prlimit") && existsSync("/usr/bin/nice");

describe.skipIf(!limitsAvailable)("LibreOffice exit classification", () => {
  /** Runs the converter with a stand-in soffice that ends as `script` says. */
  async function convertWith(script: string, maxOutputBytes = 1024): Promise<unknown> {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-exit-"));
    try {
      const soffice = join(directory, "soffice");
      await writeFile(
        soffice,
        `#!/bin/sh\nwhile [ "$1" != "--outdir" ]; do shift; done\noutdir="$2"\n${script}\n`,
      );
      await chmod(soffice, 0o755);
      const source = join(directory, "source.docx");
      await writeFile(source, "stand-in");
      return await createLibreOfficePdfConverter({ sofficePath: soffice })
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes,
          signal: new AbortController().signal,
        })
        .catch((error: unknown) => error);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  test("a failing exit is a permanent conversion failure", async () => {
    const error = await convertWith("exit 1");
    expect((error as EditableArtifactPdfConversionError).code).toBe("conversion_failed");
  });

  test("a converter killed from outside (the OOM killer) is left to a retry", async () => {
    // Like LibreOffice's launcher, which reports its killed soffice.bin as 137.
    for (const script of ["sh -c 'kill -9 $$'\nexit $?", "kill -9 $$"]) {
      const error = await convertWith(script);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EditableArtifactPdfConversionError);
    }
  });
});

describe.skipIf(!sofficeAvailable)("LibreOffice PDF conversion", () => {
  test("converts a real DOCX to a PDF holding its text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      await writeFile(source, realDocx("Opengeni PDF export check"));
      const converter = createLibreOfficePdfConverter();
      const pdf = await converter.convert({
        sourcePath: source,
        format: "docx",
        workDirectory: directory,
        maxOutputBytes: 16 * 1024 * 1024,
        signal: new AbortController().signal,
      });
      const bytes = await readFile(pdf);
      expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
      expect(new TextDecoder("latin1").decode(bytes.subarray(-64))).toContain("%%EOF");
      if (existsSync("/usr/bin/pdftotext")) {
        const text = Bun.spawnSync(["/usr/bin/pdftotext", pdf, "-"]).stdout.toString();
        expect(text).toContain("Opengeni PDF export check");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);

  test("reports a file LibreOffice cannot convert as a permanent failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      await writeFile(source, new Uint8Array(64));
      const pdf = await createLibreOfficePdfConverter()
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 16 * 1024 * 1024,
          signal: new AbortController().signal,
        })
        .catch((error: unknown) => error);
      // LibreOffice may exit 0 without output; the loop's PDF check then fails it.
      if (typeof pdf === "string") expect(existsSync(pdf)).toBe(false);
      else expect((pdf as EditableArtifactPdfConversionError).code).toBe("conversion_failed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);

  test.skipIf(!existsSync("/usr/bin/pdftotext"))(
    "never pulls local files into the PDF through include fields or external images",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
      try {
        const secret = join(directory, "secret.txt");
        await writeFile(secret, "LOCAL-FILE-CONTENT-MUST-NOT-LEAK");
        const url = new URL(`file://${secret}`).href;
        const source = join(directory, "source.docx");
        // Built straight for LibreOffice, skipping the package check, so this
        // pins the hardened profile itself.
        await writeFile(
          source,
          realDocx(
            `<w:p><w:r><w:t>Visible marker</w:t></w:r></w:p>` +
              `<w:p><w:fldSimple w:instr=" INCLUDETEXT &quot;${url}&quot; "><w:r><w:t>simple field</w:t></w:r></w:fldSimple></w:p>` +
              `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> INCLUDETEXT "${url}" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>complex field</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
              `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> INCLUDEPICTURE "${url}" \\d </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
            { raw: true },
          ),
        );
        const pdf = await createLibreOfficePdfConverter().convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 16 * 1024 * 1024,
          signal: new AbortController().signal,
        });
        const text = Bun.spawnSync(["/usr/bin/pdftotext", pdf, "-"]).stdout.toString();
        expect(text).toContain("Visible marker");
        expect(text).not.toContain("LOCAL-FILE-CONTENT-MUST-NOT-LEAK");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test("kills the whole process group at the wall timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      await writeFile(source, realDocx("timeout"));
      const error = await createLibreOfficePdfConverter({ wallTimeoutMs: 50 })
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 16 * 1024 * 1024,
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught);
      expect((error as EditableArtifactPdfConversionError).code).toBe("conversion_timeout");
      const survivors = Bun.spawnSync(["pgrep", "-f", directory]).stdout.toString().trim();
      expect(survivors).toBe("");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  test("fails a conversion that runs out of CPU time permanently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      const paragraph = "<w:p><w:r><w:t>A long paragraph of text to lay out.</w:t></w:r></w:p>";
      await writeFile(source, realDocx(paragraph.repeat(60_000), { raw: true }));
      // LibreOffice aborts on the soft limit's SIGXCPU, or its crash handler
      // stalls until the wall timeout: either way the export fails for good.
      const error = await createLibreOfficePdfConverter({ cpuSeconds: 1, wallTimeoutMs: 20_000 })
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 64 * 1024 * 1024,
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EditableArtifactPdfConversionError);
      expect(["conversion_failed", "conversion_timeout"]).toContain(
        (error as EditableArtifactPdfConversionError).code,
      );
      const survivors = Bun.spawnSync(["pgrep", "-f", directory]).stdout.toString().trim();
      expect(survivors).toBe("");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);

  test("fails a PDF over the output cap permanently, leaving no partial file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      const paragraph = "<w:p><w:r><w:t>Paragraph text that fills several pages.</w:t></w:r></w:p>";
      await writeFile(source, realDocx(paragraph.repeat(16_000), { raw: true }));
      const error = await createLibreOfficePdfConverter()
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 1_000_000,
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught);
      expect((error as EditableArtifactPdfConversionError).code).toBe("conversion_failed");
      expect(await readdir(join(directory, "out"))).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);

  test("leaves soffice.bin killed from outside (the OOM killer) to a retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-pdf-real-"));
    try {
      const source = join(directory, "source.docx");
      const paragraph = "<w:p><w:r><w:t>Paragraph text that fills several pages.</w:t></w:r></w:p>";
      await writeFile(source, realDocx(paragraph.repeat(16_000), { raw: true }));
      const pending = createLibreOfficePdfConverter()
        .convert({
          sourcePath: source,
          format: "docx",
          workDirectory: directory,
          maxOutputBytes: 64 * 1024 * 1024,
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught);
      let killed = false;
      for (let tries = 0; tries < 200 && !killed; tries += 1) {
        await Bun.sleep(25);
        const pids = Bun.spawnSync(["pgrep", "-f", `soffice.bin.*${directory}`])
          .stdout.toString()
          .trim();
        if (pids) {
          for (const pid of pids.split("\n")) process.kill(Number(pid), "SIGKILL");
          killed = true;
        }
      }
      expect(killed).toBe(true);
      const error = await pending;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EditableArtifactPdfConversionError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------

type MutableJob = {
  -readonly [K in keyof ClaimedEditableArtifactConversion]: ClaimedEditableArtifactConversion[K];
} & {
  source:
    | {
        -readonly [
          K in keyof NonNullable<ClaimedEditableArtifactConversion["source"]>
        ]: K extends "result"
          ?
              | {
                  -readonly [
                    R in keyof NonNullable<
                      NonNullable<ClaimedEditableArtifactConversion["source"]>["result"]
                    >
                  ]: NonNullable<
                    NonNullable<ClaimedEditableArtifactConversion["source"]>["result"]
                  >[R];
                }
              | null
          : NonNullable<ClaimedEditableArtifactConversion["source"]>[K];
      }
    | null;
};

type SetupOptions = Readonly<{
  modality?: "document" | "presentation";
  attemptCount?: number;
  sourceBytes?: Uint8Array;
  /** Bytes the object store holds when they differ from the recorded source. */
  storedBytes?: Uint8Array;
  source?: Partial<NonNullable<MutableJob["source"]>>;
  mutate?: (job: MutableJob) => void;
  convert?: OfficePdfConverterPort["convert"];
  pdfBytes?: Uint8Array;
  maxSourceBytes?: number;
  maxOutputBytes?: number;
  readFailure?: Error;
  succeedFailure?: Error;
  memory?: NonNullable<ConstructorParameters<typeof EditableArtifactPdfConverter>[0]["memory"]>;
  claimFailure?: Error;
  empty?: boolean;
}>;

async function setup(options: SetupOptions = {}) {
  const modality = options.modality ?? "document";
  const format = modality === "document" ? "docx" : "pptx";
  const sourceBytes = options.sourceBytes ?? officePackage(format);
  const sourceReference = `editable-artifacts/materializations/v1/sha256/${hashBytes(sourceBytes).slice(7)}`;
  const sourceOptionsHash = HASH("{}");
  const job: MutableJob = {
    scope: SCOPE,
    artifactId: "a".repeat(32),
    jobId: "b".repeat(32),
    modality,
    inputSnapshotId: "c".repeat(32),
    stateHash: HASH("state"),
    format: "pdf",
    codecId: EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecId,
    codecVersion: EDITABLE_ARTIFACT_PDF_CONVERSION_CODEC.codecVersion,
    normalizedOptions: editableArtifactPdfConversionOptions({
      format,
      codecId: `opengeni.${format}`,
      codecVersion: "1",
      optionsHash: sourceOptionsHash,
    }),
    optionsHash: HASH("pdf-options"),
    kernelVersion: "k1",
    fontRegistryHash: HASH("fonts"),
    policyHash: HASH("policy"),
    attemptCount: options.attemptCount ?? 1,
    leaseOwner: "control-pdf:test",
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    sourceJobId: "d".repeat(32),
    source: {
      format,
      state: "succeeded",
      errorCode: null,
      inputSnapshotId: "c".repeat(32),
      stateHash: HASH("state"),
      codecId: `opengeni.${format}`,
      codecVersion: "1",
      optionsHash: sourceOptionsHash,
      kernelVersion: "k1",
      fontRegistryHash: HASH("fonts"),
      policyHash: HASH("policy"),
      result: {
        objectReference: sourceReference,
        byteSize: sourceBytes.byteLength,
        contentHash: hashBytes(sourceBytes),
        mimeType: format === "docx" ? DOCX_MIME : PPTX_MIME,
      },
      ...options.source,
    },
  };
  options.mutate?.(job);

  const store = {
    renewed: 0,
    failed: [] as Array<Record<string, unknown>>,
    succeeded: [] as Array<Record<string, unknown> & { resultId: string; blobRefId: string }>,
  };
  const repository: EditableArtifactConversionRepository = {
    async claimConversions() {
      if (options.claimFailure) throw options.claimFailure;
      return options.empty ? [] : [job as ClaimedEditableArtifactConversion];
    },
    async renew() {
      store.renewed += 1;
      return new Date(Date.now() + 120_000).toISOString();
    },
    async succeed(request) {
      if (options.succeedFailure) throw options.succeedFailure;
      store.succeeded.push({ ...request } as never);
      return {} as never;
    },
    async fail(request) {
      store.failed.push({ ...request });
      return { replayed: false };
    },
  };

  const objects = {
    opens: 0,
    writes: [] as Array<{ contentType: string; bytes: number[] }>,
  };
  const stored = options.storedBytes ?? sourceBytes;
  const read: BoundedObjectReadPort = {
    async open(input) {
      objects.opens += 1;
      if (options.readFailure) throw options.readFailure;
      expect(input.opaqueReference).toBe(sourceReference);
      return {
        byteSize: stored.byteLength,
        contentType: format === "docx" ? DOCX_MIME : PPTX_MIME,
        async *chunks() {
          yield stored.slice(0, 7);
          yield stored.slice(7);
        },
        async assertUnchanged() {},
        async close() {},
      };
    },
  };

  const temporaryRoot = await mkdtemp(join(tmpdir(), "opengeni-pdf-loop-"));
  temporaryRoots.push(temporaryRoot);
  const converted: Array<{ format: string; bytes: Uint8Array }> = [];
  const converter = new EditableArtifactPdfConverter(
    {
      store: repository,
      objects: {
        read,
        write: {
          async write(input) {
            const parts: Uint8Array[] = [];
            for await (const chunk of input.chunks) parts.push(chunk);
            const bytes = Buffer.concat(parts);
            if (bytes.byteLength > input.maxBytes) throw new Error("over cap");
            objects.writes.push({ contentType: input.contentType, bytes: Array.from(bytes) });
            return {
              opaqueReference: `editable-artifacts/materializations/v1/sha256/${hashBytes(bytes).slice(7)}`,
              byteSize: bytes.byteLength,
              contentHash: hashBytes(bytes),
            };
          },
        },
      },
      converter: {
        async convert(input) {
          converted.push({
            format: input.format,
            bytes: new Uint8Array(await readFile(input.sourcePath)),
          });
          if (options.convert) return await options.convert(input);
          const path = join(input.workDirectory, "out.pdf");
          await writeFile(path, options.pdfBytes ?? FAKE_PDF);
          return path;
        },
      },
      sleep: async (_ms, signal) => !signal.aborted && false,
      temporaryRoot,
      ...(options.memory ? { memory: options.memory } : {}),
    },
    {
      owner: "control-pdf:test",
      ...(options.maxSourceBytes ? { maxSourceBytes: options.maxSourceBytes } : {}),
      ...(options.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {}),
    },
  );
  return {
    job,
    store,
    objects,
    converter,
    converted,
    sourceBytes,
    temporaryRoot,
    async leftovers() {
      const entries = await readdir(temporaryRoot);
      await rm(temporaryRoot, { recursive: true, force: true });
      return entries;
    },
  };
}

function hashBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** A small Office package with one relationship part; optionally hostile. */
function officePackage(
  format: "docx" | "pptx",
  options: Readonly<{
    external?: string;
    rawTargetMode?: string;
    deflate?: boolean;
    tampered?: boolean;
    relsName?: string;
  }> = {},
): Uint8Array {
  const root = format === "docx" ? "word/document.xml" : "ppt/presentation.xml";
  const mode =
    options.rawTargetMode ??
    (options.external === undefined ? "" : `TargetMode="${options.external}"`);
  const rels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${root}" ${mode}/></Relationships>`;
  return zip(
    [
      ["[Content_Types].xml", "<Types/>"],
      [options.relsName ?? "_rels/.rels", rels],
      [root, options.tampered ? "<changed/>" : "<root/>"],
    ],
    options.deflate === true,
  );
}

/** A minimal DOCX that LibreOffice opens: one paragraph of text, or raw body XML. */
function realDocx(text: string, options: Readonly<{ raw?: boolean }> = {}): Uint8Array {
  const body = options.raw ? text : `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  return zip(
    [
      [
        "[Content_Types].xml",
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ],
      [
        "_rels/.rels",
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ],
      [
        "word/document.xml",
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
      ],
    ],
    true,
  );
}

function zip(files: ReadonlyArray<readonly [string, string]>, deflate: boolean): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = encoder.encode(name);
    const raw = encoder.encode(content);
    const data = deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = crc32(raw);
    const local = new Uint8Array(30 + nameBytes.byteLength + data.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, deflate ? 8 : 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.byteLength);
    locals.push(local);
    const central = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, deflate ? 8 : 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.byteLength;
  }
  const centralSize = centrals.reduce((sum, value) => sum + value.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
