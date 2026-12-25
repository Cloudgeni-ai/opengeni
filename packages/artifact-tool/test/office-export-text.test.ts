import { describe, expect, test } from "bun:test";

import JSZip from "jszip";

import { Document } from "../src/document";
import { exportDocx } from "../src/document-docx-codec";
import {
  exportProjectedPresentationPptx,
  type ProjectedPresentation,
} from "../src/materializer-presentation";
import { Presentation, PresentationFile } from "../src/presentation";
import { canonicalizeGeneratedPptx } from "../src/presentation-pptx";
import { Workbook } from "../src/spreadsheet";
import { SpreadsheetFile } from "../src/spreadsheet-file";

/** JSZip reads text in blocks of this many UTF-16 units and encodes each block on its own. */
const BLOCK = 16 * 1024;
const EMOJI = "😀";
/** As long as the emoji in UTF-16 units, but safe to split. */
const MARKER = "@@";

type Export = (text: string) => Promise<Uint8Array>;
type Read = (bytes: Uint8Array) => Promise<Uint8Array>;

const partOf =
  (...path: string[]): Read =>
  async (bytes) => {
    let data = bytes;
    for (const name of path) {
      data = await (await JSZip.loadAsync(data)).file(name)!.async("uint8array");
    }
    return data;
  };

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Text ending in an emoji whose two halves fall on either side of a block edge in the part. */
async function textAcrossBlocks(write: Export, read: Read): Promise<string> {
  const start = decode(await read(await write(MARKER))).indexOf(MARKER);
  expect(start).toBeGreaterThan(0);
  const padding = "a".repeat((2 * BLOCK - 1 - (start % BLOCK)) % BLOCK);
  const aligned = decode(await read(await write(padding + MARKER))).indexOf(MARKER);
  expect(aligned % BLOCK).toBe(BLOCK - 1);
  return padding + EMOJI;
}

async function expectWholeCharacters(write: Export, read: Read): Promise<void> {
  const text = await textAcrossBlocks(write, read);
  const written = decode(await read(await write(text)));
  expect(written.indexOf(EMOJI) % BLOCK).toBe(BLOCK - 1);
  expect(written).toContain(`a${EMOJI}`);
  expect(written).not.toContain("\uFFFD");
}

async function workbookWith(fill: (sheet: ReturnType<Workbook["worksheets"]["add"]>) => void) {
  const workbook = Workbook.create();
  fill(workbook.worksheets.add("Data"));
  return (await SpreadsheetFile.exportXlsx(workbook)).bytes();
}

function presentationWith(
  fill: (slide: ReturnType<Presentation["slides"]["add"]>) => void,
): Promise<Uint8Array> {
  const presentation = Presentation.create({ slideSize: { width: 960, height: 540 } });
  fill(presentation.slides.add());
  return PresentationFile.exportPptx(presentation).then((file) => file.bytes());
}

const chart: Export = (text) =>
  presentationWith((slide) => {
    slide.charts.add("bar", {
      name: "chart",
      title: "Chart",
      position: { left: 90, top: 90, width: 600, height: 300 },
      categories: ["one", text],
      series: [{ name: "Series", values: [1, 2] }],
    });
  });

describe("characters that meet a block edge in an exported Office file", () => {
  test("Excel cell text", async () => {
    await expectWholeCharacters(
      (text) =>
        workbookWith((sheet) => {
          sheet.getRange("A1").values = [[text]];
        }),
      partOf("xl/sharedStrings.xml"),
    );
  });

  test("Excel formula text", async () => {
    await expectWholeCharacters(
      (text) =>
        workbookWith((sheet) => {
          // A formula has a length limit, so the padding goes into cells above. Each of
          // those is written twice, as the formula and as its saved result.
          const padding = text.length - EMOJI.length;
          const above = "a".repeat(Math.floor(padding / 2));
          for (let row = 0; row < 3; row += 1) {
            sheet.getCell(row, 0).formulas = [
              [`="${above.slice(row * 4_000, (row + 1) * 4_000)}"`],
            ];
          }
          sheet.getCell(3, 0).formulas = [
            [`="a${"a".repeat(padding % 2)}${text.slice(-EMOJI.length)}"`],
          ];
        }),
      partOf("xl/worksheets/sheet1.xml"),
    );
  });

  test("the exported workbook reads back the same", async () => {
    const write: Export = (text) =>
      workbookWith((sheet) => {
        sheet.getRange("A1").values = [[text]];
      });
    const text = await textAcrossBlocks(write, partOf("xl/sharedStrings.xml"));
    const reopened = await SpreadsheetFile.importXlsx(await write(text));
    expect(reopened.worksheets.getItem("Data").getRange("A1").values).toEqual([[text]]);
  });

  test("PowerPoint slide text", async () => {
    await expectWholeCharacters(
      (text) =>
        presentationWith((slide) => {
          slide.shapes.add({
            geometry: "textbox",
            name: "body",
            position: { left: 10, top: 10, width: 500, height: 80 },
          }).text = text;
        }),
      partOf("ppt/slides/slide1.xml"),
    );
  });

  test("PowerPoint chart labels", async () => {
    await expectWholeCharacters(chart, partOf("ppt/charts/chart1.xml"));
  });

  test("the workbook inside a PowerPoint chart", async () => {
    await expectWholeCharacters(
      chart,
      partOf("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx", "xl/sharedStrings.xml"),
    );
  });

  test("PowerPoint notes written from a live presentation", async () => {
    await expectWholeCharacters(
      (text) =>
        exportProjectedPresentationPptx({
          slideWidthEmu: 9_144_000,
          slideHeightEmu: 5_143_500,
          slides: [
            {
              background: { kind: "none" },
              nodes: [],
              notes: { paragraphs: [{ runs: [{ text }] }] },
            },
          ],
          semanticHash: "",
        } as unknown as ProjectedPresentation),
      partOf("ppt/notesSlides/notesSlide1.xml"),
    );
  });

  test("PowerPoint slides with repaired paragraphs", async () => {
    await expectWholeCharacters(async (text) => {
      const zip = new JSZip();
      zip.file("ppt/slides/slide1.xml", new TextEncoder().encode(`<a:p>${text}</a:p>`));
      return await canonicalizeGeneratedPptx(await zip.generateAsync({ type: "uint8array" }), {
        repairParagraphProperties: true,
      });
    }, partOf("ppt/slides/slide1.xml"));
  });

  test("Word text", async () => {
    await expectWholeCharacters(async (text) => {
      const document = Document.create();
      document.blocks.addParagraph(text);
      return (await exportDocx(document)).bytes();
    }, partOf("word/document.xml"));
  });
});

test("half a character in Excel text becomes one replacement character", async () => {
  const bytes = await workbookWith((sheet) => {
    sheet.getRange("A1:A2").values = [["high \uD83D."], ["low \uDE00."]];
  });
  const strings = decode(await partOf("xl/sharedStrings.xml")(bytes));
  expect(strings).toContain("high \uFFFD.");
  expect(strings).toContain("low \uFFFD.");
});

test("exporting a chart leaves JSZip as it was", async () => {
  const before = Object.getOwnPropertyDescriptors(JSZip.prototype);
  await chart("label");
  expect(Object.getOwnPropertyDescriptors(JSZip.prototype)).toEqual(before);
});
