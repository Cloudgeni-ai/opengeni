import { describe, expect, test } from "bun:test";
import { LiteParse } from "@llamaindex/liteparse";
import type { FileAsset } from "@opengeni/contracts";
import sharp from "sharp";
import {
  DocumentTooLargeToReadError,
  type DocumentParserMemory,
  DocumentReadWaitingError,
  readFileText,
} from "../src/file-text";
import { IsolatedProcessLimitError } from "../src/isolated-process";
import { LiteParseDocumentParser } from "../src/parsing";

const MIB = 1024 * 1024;

const stream = (content: string, entries = "") =>
  `<< ${entries} /Length ${content.length} >>\nstream\n${content}\nendstream`;

/** One page with these lines; `font` and `after` are PDF objects, from number 5 on. */
function pdf(
  lines: string[],
  {
    font = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    after = [] as string[],
  } = {},
): Uint8Array {
  const show = after.length ? " /Fm1 Do" : "";
  const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((line) => `${line.startsWith("<") ? line : `(${line})`} Tj T*`).join(" ")} ET${show}`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << ${after.length ? `/Fm1 ${5 + font.length} 0 R` : ""} >> >> >>`,
    stream(content),
    ...font,
    ...after,
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = out.length;
  const size = objects.length + 1;
  out += `xref\n0 ${size}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A TrueType font of 127 empty glyphs that says nothing of which characters they are. */
function blankFont(): Buffer {
  const glyphs = 127;
  const shorts = (...values: number[]) => {
    const bytes = Buffer.alloc(values.length * 2);
    values.forEach((value, index) => bytes.writeUInt16BE(value, index * 2));
    return bytes;
  };
  const tables: Array<[string, Buffer]> = [
    ["glyf", Buffer.alloc(4)],
    [
      "head",
      shorts(
        1,
        0,
        1,
        0,
        0,
        0,
        0x5f0f,
        0x3cf5,
        0,
        1000,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        500,
        700,
        0,
        8,
        2,
        0,
        0,
      ),
    ],
    ["hhea", shorts(1, 0, 700, 0, 0, 600, 0, 0, 500, 1, 0, 0, 0, 0, 0, 0, 0, 1)],
    ["hmtx", shorts(600, ...Array<number>(glyphs).fill(0))],
    ["loca", shorts(...Array<number>(glyphs + 1).fill(0))],
    ["maxp", shorts(1, 0, glyphs, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)],
  ];
  const header = [shorts(1, 0, tables.length, 64, 2, 32)];
  let offset = 12 + tables.length * 16;
  const bodies = tables.map(([name, body]) => {
    const entry = Buffer.alloc(16);
    entry.write(name, 0, "latin1");
    entry.writeUInt32BE(offset, 8);
    entry.writeUInt32BE(body.length, 12);
    header.push(entry);
    const padded = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
    offset += padded.length;
    return padded;
  });
  return Buffer.concat([...header, ...bodies]);
}

/** A picture of these lines inside a form, for a page with one font object. */
async function hiddenPicture(lines: string[], firstObject = 6): Promise<string[]> {
  // The picture is another page, so the reader needs no font of this machine.
  const [shot] = await new LiteParse({ quiet: true, dpi: 200 }).screenshot(pdf(lines), [1]);
  const { data, info } = await sharp(shot!.imageBuffer)
    .extract({ left: 150, top: 100, width: 800, height: 250 })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [
    stream(
      "q 480 0 0 150 0 0 cm /Im1 Do Q",
      `/Type /XObject /Subtype /Form /BBox [0 0 480 150] /Matrix [1 0 0 1 60 60] /Resources << /XObject << /Im1 ${firstObject + 1} 0 R >> >>`,
    ),
    stream(
      `${data.toString("hex")}>`,
      `/Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode`,
    ),
  ];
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

  test("keeps stored text in a font that doesn't name its characters", async () => {
    const shown = ["Fire door closed at night", "Insulated wall with plaster"];
    const lines = [...shown, "Drawing number A-201"];
    const codes = (line: string) => `<${Buffer.from(line, "utf16le").swap16().toString("hex")}>`;
    const parsed = await new LiteParseDocumentParser().parse(
      pdf(lines.map(codes), {
        font: [
          "<< /Type /Font /Subtype /Type0 /BaseFont /Blank /Encoding /Identity-H /DescendantFonts [6 0 R] >>",
          "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Blank /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /CIDToGIDMap /Identity /FontDescriptor 7 0 R /DW 600 >>",
          "<< /Type /FontDescriptor /FontName /Blank /Flags 4 /FontBBox [0 0 500 700] /ItalicAngle 0 /Ascent 700 /Descent 0 /CapHeight 700 /StemV 80 /FontFile2 8 0 R >>",
          stream(`${blankFont().toString("hex")}>`, "/Filter /ASCIIHexDecode"),
        ],
        after: await hiddenPicture([...shown, "Inspected every second winter"], 9),
      }),
      file("a.pdf", "application/pdf"),
    );
    for (const line of lines) expect(parsed.text).toContain(line);
    expect(parsed.text.replace(/\s+/gu, " ")).toContain("Inspected every second winter");
  }, 60_000);

  test("reads a picture inside another object of a page full of text", async () => {
    const lines = Array.from(
      { length: 32 },
      (_, index) =>
        `Paragraph ${index + 1} explains at some length how the old bridge was built, by whom and why`,
    );
    const parsed = await new LiteParseDocumentParser().parse(
      pdf(lines, {
        after: await hiddenPicture([
          "Bearing capacity twelve tonnes",
          "Inspected every second winter",
        ]),
      }),
      file("a.pdf", "application/pdf"),
    );
    expect(parsed.text).toContain(lines[31]!);
    expect(parsed.text.split("Paragraph 3 ")).toHaveLength(2);
    const text = parsed.text.replace(/\s+/gu, " ");
    expect(text).toContain("Bearing capacity twelve tonnes");
    expect(text).toContain("Inspected every second winter");
  }, 120_000);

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
