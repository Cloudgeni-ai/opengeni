import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { DocxImportError } from "../src/document-docx-import";
import { importDocx } from "../src/document-docx-codec";
import { UnsupportedArtifactFeatureError } from "../src/errors";
import { modelOfficeSource } from "../src/office-model-refusal";
import { Presentation, PresentationFile, PresentationSecurityError } from "../src/presentation";
import { Workbook } from "../src/spreadsheet";
import { SpreadsheetFile, SpreadsheetSecurityError } from "../src/spreadsheet-file";
import { asArrayBuffer, docxFixture } from "./docx-package-fixture";

async function edited(
  source: Uint8Array,
  part: string,
  from: string,
  to: string,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(source);
  const xml = await zip.file(part)!.async("string");
  expect(xml).toContain(from);
  zip.file(part, xml.replace(from, to));
  return await zip.generateAsync({ type: "uint8array" });
}

async function failure(run: Promise<unknown>): Promise<unknown> {
  return await run.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("Office values the editable model does not take", () => {
  test("a workbook with one is refused by name", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Sheet1");
    sheet.getRange("A1:B2").values = [
      ["Name", "Total"],
      ["a", 1],
    ];
    sheet.tables.add("A1:B2", true, "Totals");
    const source = new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());
    const table = await failure(
      SpreadsheetFile.importXlsx(
        await edited(source, "xl/tables/table1.xml", 'ref="A1:B2"', 'ref="XFE1048577"'),
      ),
    );
    expect(table).toBeInstanceOf(SpreadsheetSecurityError);
    expect(String(table)).toContain(
      "The workbook contains an invalid or unsupported value: Row is outside the XLSX range",
    );

    const number = await failure(
      SpreadsheetFile.importXlsx(
        await edited(
          source,
          "xl/worksheets/sheet1.xml",
          "</row></sheetData>",
          '<c r="C2" t="0"><is><t>x</t></is></c></row></sheetData>',
        ),
      ),
    );
    expect(number).toBeInstanceOf(SpreadsheetSecurityError);
    expect((number as Error).message).toBe("The workbook contains an invalid or unsupported value");
  });

  test("a document with one is refused by name", async () => {
    const refused = await failure(
      importDocx(
        asArrayBuffer(
          await docxFixture({
            body: `<w:p><w:r><w:rPr><w:rStyle w:val="Missing"/></w:rPr><w:t>a</w:t></w:r></w:p>`,
          }),
        ),
      ),
    );
    expect(refused).toBeInstanceOf(DocxImportError);
    expect((refused as Error).message).toContain("references missing style Missing");
  });

  test("a presentation with one is refused by name", async () => {
    const presentation = Presentation.create();
    presentation.slides.add().shapes.add({
      geometry: "textbox",
      position: { left: 10, top: 10, width: 200, height: 50 },
    }).text = "Title";
    const source = new Uint8Array(
      await (await PresentationFile.exportPptx(presentation)).arrayBuffer(),
    );
    for (const placeholder of ['type="-1"', 'type="title" idx="99999999999"']) {
      const refused = await failure(
        PresentationFile.importPptx(
          await edited(
            source,
            "ppt/slides/slide1.xml",
            "<p:nvPr></p:nvPr>",
            `<p:nvPr><p:ph ${placeholder}/></p:nvPr>`,
          ),
        ),
      );
      expect(refused).toBeInstanceOf(PresentationSecurityError);
    }
  });

  test("a refusal that already names its reason is left alone", () => {
    const reason = new UnsupportedArtifactFeatureError("document", "pictures", "test");
    const refuse = (detail: string): Error => new Error(`refused${detail}`);
    expect(() =>
      modelOfficeSource(() => {
        throw reason;
      }, refuse),
    ).toThrow(reason);
    expect(modelOfficeSource(() => 1, refuse)).toBe(1);
  });

  test("content too long or nested too deeply is named without the engine's wording", () => {
    const nest = (): number => 1 + nest();
    expect(() => modelOfficeSource(nest, (detail) => new Error(`refused${detail}`))).toThrow(
      /^refused: its content is too long or nested too deeply$/,
    );
  });
});
