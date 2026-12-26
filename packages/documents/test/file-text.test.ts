import { describe, expect, test } from "bun:test";
import type { FileAsset } from "@opengeni/contracts";
import {
  DocumentTooLargeToReadError,
  type DocumentParserMemory,
  DocumentReadWaitingError,
  readFileText,
} from "../src/file-text";
import { IsolatedProcessLimitError } from "../src/isolated-process";
import { LiteParseDocumentParser } from "../src/parsing";

const MIB = 1024 * 1024;

function pdf(lines: string[]): Uint8Array {
  const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const file = (filename: string, contentType: string) =>
  ({ id: "file-1", workspaceId: "workspace-1", filename, contentType }) as unknown as FileAsset;

/** A budget that records what was asked for and what is still held. */
function budget(totalBytes: number) {
  const asked: number[] = [];
  let held = 0;
  const memory: DocumentParserMemory = {
    totalBytes,
    take: async (bytes) => {
      asked.push(bytes);
      held += bytes;
      return () => {
        held -= bytes;
      };
    },
  };
  return { memory, asked, held: () => held };
}

const outOf = (limit: "memory" | "time") =>
  new DocumentTooLargeToReadError({ cause: new IsolatedProcessLimitError(limit) });

describe("reading a file in its own process", () => {
  test("reads a PDF's text and gives its memory back", async () => {
    const share = budget(2_048 * MIB);
    const parsed = await new LiteParseDocumentParser({ memory: share.memory }).parse(
      pdf(["Hello from a page", "Second line"]),
      file("a.pdf", "application/pdf"),
    );
    expect(parsed.text).toContain("Hello from a page");
    expect(parsed.text).toContain("Second line");
    expect(share.asked).toHaveLength(1);
    expect(share.held()).toBe(0);
  }, 60_000);

  test("keeps the parser's own errors, and plain text of an unknown type", async () => {
    const parser = new LiteParseDocumentParser();
    await expect(
      parser.parse(new TextEncoder().encode("%PDF-1.4 broken"), file("a.pdf", "application/pdf")),
    ).rejects.toThrow(/PDF error/u);
    const code = await parser.parse(
      new TextEncoder().encode("let a = 1;"),
      file("a.xyz", "application/octet-stream"),
    );
    expect(code.text).toBe("let a = 1;");
  }, 60_000);

  test("a cancelled reading stops with the reason", async () => {
    const stop = new AbortController();
    stop.abort(new Error("cancelled"));
    await expect(
      new LiteParseDocumentParser().parse(pdf(["Text"]), file("a.pdf", "application/pdf"), {
        signal: stop.signal,
      }),
    ).rejects.toThrow("cancelled");
  }, 60_000);

  test("a read without its own wait stops waiting when its memory says so", async () => {
    const memory: DocumentParserMemory = {
      totalBytes: 2_048 * MIB,
      waitMilliseconds: 50,
      take: (_bytes, signal) =>
        new Promise((_granted, refused) => {
          signal?.addEventListener("abort", () => refused(signal.reason), { once: true });
        }),
    };
    await expect(
      new LiteParseDocumentParser({ memory }).parse(
        pdf(["Text"]),
        file("a.pdf", "application/pdf"),
      ),
    ).rejects.toBeInstanceOf(DocumentReadWaitingError);
  }, 10_000);

  test("a read cancelled while it waits stops with the reason", async () => {
    const stop = new AbortController();
    const memory: DocumentParserMemory = {
      totalBytes: 2_048 * MIB,
      waitMilliseconds: 5_000,
      take: (_bytes, signal) =>
        new Promise((_granted, refused) => {
          signal?.addEventListener("abort", () => refused(signal.reason), { once: true });
          stop.abort(new Error("cancelled"));
        }),
    };
    await expect(
      new LiteParseDocumentParser({ memory }).parse(
        pdf(["Text"]),
        file("a.pdf", "application/pdf"),
        { signal: stop.signal },
      ),
    ).rejects.toThrow("cancelled");
  }, 10_000);

  test("reads a file again with more memory only when it ran out of memory", async () => {
    const share = budget(1_408 * MIB);
    const limits: number[] = [];
    const text = await readFileText(new Uint8Array(1), {
      memory: share.memory,
      readWithin: async (_bytes, { memoryBytes }) => {
        // The first share is given back before the larger one is asked for.
        expect(share.held()).toBe(memoryBytes!);
        limits.push(memoryBytes!);
        if (limits.length === 1) throw outOf("memory");
        return "text";
      },
    });
    expect(text).toBe("text");
    expect(limits).toEqual([700 * MIB, 1_408 * MIB]);
    expect(share.held()).toBe(0);

    let reads = 0;
    const tooSlow = readFileText(new Uint8Array(1), {
      memory: share.memory,
      readWithin: async () => {
        reads += 1;
        throw outOf("time");
      },
    });
    await expect(tooSlow).rejects.toBeInstanceOf(DocumentTooLargeToReadError);
    expect(reads).toBe(1);
  });

  test("a file that needs more than there is gets one clear refusal", async () => {
    let reads = 0;
    const share = budget(512 * MIB);
    const reading = readFileText(new Uint8Array(1), {
      memory: share.memory,
      readWithin: async () => {
        reads += 1;
        throw outOf("memory");
      },
    });
    await expect(reading).rejects.toThrow("too large or complex to read");
    expect(reads).toBe(1);
    expect(share.held()).toBe(0);
  });

  test("a second reading that would wait too long goes back in line as a large one", async () => {
    const limits: number[] = [];
    const memory: DocumentParserMemory = {
      totalBytes: 2_048 * MIB,
      // The large share is never free: another file's reading holds part of it.
      take: async (bytes, signal) => {
        if (bytes === 700 * MIB) return () => undefined;
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const reading = readFileText(new Uint8Array(1), {
      memory,
      waitMilliseconds: 50,
      readWithin: async (_bytes, { memoryBytes }) => {
        limits.push(memoryBytes!);
        throw outOf("memory");
      },
    });
    const error = await reading.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DocumentReadWaitingError);
    expect((error as DocumentReadWaitingError).large).toBe(true);
    expect(limits).toEqual([700 * MIB]);
  });

  test("a file known to be large starts with the large share", async () => {
    const share = budget(2_048 * MIB);
    await readFileText(new Uint8Array(1), {
      memory: share.memory,
      large: true,
      readWithin: async () => "text",
    });
    expect(share.asked).toEqual([2_048 * MIB]);
    expect(share.held()).toBe(0);
  });
});
