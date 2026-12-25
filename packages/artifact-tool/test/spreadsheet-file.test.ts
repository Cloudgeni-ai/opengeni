import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";

import { leftOutOnImport } from "../src/office-left-out";
import { inspectXml } from "../src/spreadsheet-xlsx-codec/inspect-xml";
import { detectOpaqueXmlFeature } from "../src/spreadsheet-xlsx-codec/opaque-features";
import { DEFAULT_XLSX_IMPORT_LIMITS } from "../src/spreadsheet-xlsx-codec/options";
import {
  SpreadsheetFidelityError,
  SpreadsheetFile,
  SpreadsheetSecurityError,
} from "../src/spreadsheet-file";
import { InvalidSpreadsheetImageError, Workbook } from "../src/spreadsheet";
import { preflightXlsx } from "../src/spreadsheet-xlsx-codec/preflight";
import { importWorkbook, loadExcelWorkbook } from "../src/spreadsheet-xlsx-codec/workbook";

describe("XLSX codec", () => {
  test("exports an empty workbook as one blank sheet, since XLSX requires a sheet", async () => {
    const exported = await SpreadsheetFile.exportXlsx(Workbook.create());
    const imported = await SpreadsheetFile.importXlsx(exported);
    expect(imported.worksheets.items.map((sheet) => sheet.name)).toEqual(["Sheet1"]);
    expect([...imported.worksheets.getItem("Sheet1").cellEntries()]).toEqual([]);
  });

  test("keeps carriage returns, control characters and literal escapes in cell text", async () => {
    const texts = [
      "a\r\nb",
      "tab\there\nnext",
      "x\u0001\u007fy",
      "id_x0041_z",
      "_x000d_",
      "_x_x0042_",
      "end\ufffe\uffff",
    ];
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("S");
    sheet.getRange("A1:G1").values = [texts];
    sheet.getRange("A3:G4").values = [texts, texts];
    sheet.tables.add("A3:G4", true, "Texts");
    const exported = await SpreadsheetFile.exportXlsx(workbook);
    const imported = await SpreadsheetFile.importXlsx(exported);
    expect(imported.worksheets.getItem("S").getRange("A1:G1").values).toEqual([texts]);
    expect(imported.worksheets.getItem("S").getRange("A3:G4").values).toEqual([texts, texts]);
  });

  test("limits the text that cells repeat, plain or rich", async () => {
    const workbookOf = async (value: ExcelJS.CellValue, cells: number): Promise<Uint8Array> => {
      const source = new ExcelJS.Workbook();
      const sheet = source.addWorksheet("S");
      for (let row = 1; row <= cells; row += 1) sheet.getCell(row, 1).value = value;
      return new Uint8Array(await source.xlsx.writeBuffer({ useSharedStrings: true } as never));
    };
    const text = "ab c".repeat(8_000);
    const rich = { richText: [{ text }, { font: { bold: true }, text: "end" }] };
    for (const [value, expected] of [
      [text, text],
      [rich, `${text}end`],
    ] as const) {
      const imported = await SpreadsheetFile.importXlsx(await workbookOf(value, 20));
      expect(imported.worksheets.getItem("S").getRange("A20").values).toEqual([[expected]]);
      await expect(
        SpreadsheetFile.importXlsx(await workbookOf(value, 1_100)),
      ).rejects.toMatchObject({
        code: "limit-exceeded",
        message: "This workbook is too large: its cells repeat too much text",
      });
    }
  });

  test("limits the bytes of all cell text", async () => {
    const workbookOf = async (cells: number): Promise<Uint8Array> => {
      const source = new ExcelJS.Workbook();
      const sheet = source.addWorksheet("S");
      const text = "\u6f22".repeat(30_000);
      for (let row = 1; row <= cells; row += 1) sheet.getCell(row, 1).value = text;
      return new Uint8Array(await source.xlsx.writeBuffer({ useSharedStrings: true } as never));
    };
    const imported = await SpreadsheetFile.importXlsx(await workbookOf(300));
    expect(imported.worksheets.getItem("S").getRange("A300").values).toEqual([
      ["\u6f22".repeat(30_000)],
    ]);
    // Below the limit on repeated characters.
    await expect(SpreadsheetFile.importXlsx(await workbookOf(760))).rejects.toMatchObject({
      code: "limit-exceeded",
      message: "This workbook is too large: its cells hold too much text",
    });
  });

  test("limits the rule text that validated cells repeat", async () => {
    const workbookOf = async (cells: number): Promise<Uint8Array> => {
      const source = new ExcelJS.Workbook();
      const sheet = source.addWorksheet("S");
      const rule = {
        type: "list" as const,
        formulae: ['"Yes,No"'],
        prompt: "p".repeat(20_000),
        error: "e".repeat(20_000),
      };
      for (let row = 1; row <= cells; row += 1) {
        sheet.getCell(row, 1).value = row;
        sheet.getCell(row, 1).dataValidation = rule;
      }
      return new Uint8Array(await source.xlsx.writeBuffer());
    };
    const imported = await SpreadsheetFile.importXlsx(await workbookOf(1_700));
    const rules = imported.worksheets.getItem("S").dataValidations.all();
    expect(rules).toHaveLength(1_700);
    expect(rules[19]!.config.rule).toMatchObject({
      type: "list",
      values: ["Yes", "No"],
      prompt: "p".repeat(20_000),
    });
    await expect(SpreadsheetFile.importXlsx(await workbookOf(3_300))).rejects.toMatchObject({
      code: "limit-exceeded",
      message: "This workbook is too large: its data validation rules repeat too much text",
    });
  });

  test("imports a sheet without a saved view", async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet("S");
    for (let row = 1; row <= 4; row += 1) sheet.getCell(`A${row}`).value = row;
    sheet.fillFormula("B1:B4", "A1*2", [2, 4, 6, 8]);
    const bytes = new Uint8Array(await source.xlsx.writeBuffer());

    const imported = await SpreadsheetFile.importXlsx(new Blob([bytes]));
    const range = imported.worksheets.getItem("S").getRange("B1:B4");
    expect(range.values).toEqual([[2], [4], [6], [8]]);
  });

  test("imports the package layout openpyxl writes", async () => {
    const { default: JSZip } = await import("jszip");
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet("S");
    sheet.addTable({
      name: "T1",
      ref: "A1",
      headerRow: true,
      columns: [{ name: "Item" }, { name: "Cost" }],
      rows: [["Pen", 3]],
    });
    sheet.getCell("D1").note = "Check this";
    const imageId = source.addImage({ base64: ONE_PIXEL_PNG, extension: "png" });
    sheet.addImage(imageId, { tl: { col: 5, row: 1 }, ext: { width: 4, height: 4 } });
    const zip = await JSZip.loadAsync(await source.xlsx.writeBuffer());
    const read = async (name: string) => await zip.file(name)!.async("string");

    // Targets start at the package root, comments have their own folder and
    // drawings use the default namespace.
    const comments = await read("xl/comments1.xml");
    zip.remove("xl/comments1.xml");
    zip.file("xl/comments/comment1.xml", comments);
    zip.file(
      "[Content_Types].xml",
      (await read("[Content_Types].xml")).replace("/xl/comments1.xml", "/xl/comments/comment1.xml"),
    );
    const workbookRels = "xl/_rels/workbook.xml.rels";
    zip.file(workbookRels, (await read(workbookRels)).replaceAll('Target="', 'Target="/xl/'));
    const sheetRels = "xl/worksheets/_rels/sheet1.xml.rels";
    zip.file(
      sheetRels,
      (await read(sheetRels))
        .replace("../comments1.xml", "../comments/comment1.xml")
        .replaceAll('Target="../', 'Target="/xl/'),
    );
    const withDrawing = async (picture: boolean) => {
      zip.file(
        "xl/drawings/drawing1.xml",
        '<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>',
      );
      if (!picture) {
        zip.file(
          "xl/drawings/_rels/drawing1.xml.rels",
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
        );
      }
      return await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    };

    await expect(SpreadsheetFile.importXlsx(await withDrawing(true))).rejects.toMatchObject({
      name: "SpreadsheetSecurityError",
      entryName: "xl/drawings/drawing1.xml",
    });
    const imported = await SpreadsheetFile.importXlsx(await withDrawing(false));
    const importedSheet = imported.worksheets.getItem("S");
    expect(importedSheet.getRange("A1:B2").values).toEqual([
      ["Item", "Cost"],
      ["Pen", 3],
    ]);
    expect(importedSheet.tables.items.map((table) => table.name)).toEqual(["T1"]);
    expect(imported.toJSON().comments.map((thread) => thread.comments[0]?.text)).toEqual([
      "Check this",
    ]);
  });

  test("resolves every valid spelling of a part's path and never leaves a linked part out", async () => {
    const { bytes, relationships } = await linkedXlsx();
    const targets: Record<string, string> = {
      "worksheets/sheet1.xml": "xl/_rels/workbook.xml.rels",
      "../tables/table1.xml": relationships,
      "../drawings/drawing1.xml": relationships,
      "../media/image1.png": "xl/drawings/_rels/drawing1.xml.rels",
    };
    for (const [target, part] of Object.entries(targets)) {
      const path = target.replace(/^\.\.\//, "");
      for (const spelling of [
        `/xl/${path}`,
        `/xl/../xl/${path}`,
        `/xl/./${path}`,
        `${target.startsWith("../") ? "../" : ""}theme/../${path}`,
        target.replace(path, path.toUpperCase().replace("PNG", "png").replace("XML", "xml")),
      ]) {
        const imported = await SpreadsheetFile.importXlsx(
          await editXlsx(bytes, {
            [part]: (xml) => xml.replace(`Target="${target}"`, `Target="${spelling}"`),
          }),
        );
        const sheet = imported.worksheets.getItem("S");
        expect(sheet.getRange("A1:B2").values).toEqual([
          ["Item", "Cost"],
          ["Pen", 3],
        ]);
        expect(sheet.tables.items.map((table) => table.name)).toEqual(["T1"]);
        expect(sheet.images.items).toHaveLength(1);

        const again = await SpreadsheetFile.importXlsx(await SpreadsheetFile.exportXlsx(imported));
        const sheetAgain = again.worksheets.getItem("S");
        expect(sheetAgain.getRange("A1:B2").values).toEqual(sheet.getRange("A1:B2").values);
        expect(sheetAgain.tables.items.map((table) => table.name)).toEqual(["T1"]);
        expect(sheetAgain.images.items).toHaveLength(1);
      }
      for (const hostile of [
        `/../xl/${path}`,
        `../../../${path}`,
        `//xl/${path}`,
        `/xl/%2e%2e/xl/${path}`,
        `/xl\\${path}`,
        `file:///xl/${path}`,
        `/xl/missing/${path}`,
      ]) {
        await expect(
          SpreadsheetFile.importXlsx(
            await editXlsx(bytes, {
              [part]: (xml) => xml.replace(`Target="${target}"`, `Target="${hostile}"`),
            }),
          ),
        ).rejects.toBeInstanceOf(SpreadsheetSecurityError);
      }
    }

    // ExcelJS reads only the part names Excel writes.
    for (const [from, to, part] of [
      ["worksheets/sheet1.xml", "worksheets/data.xml", "xl/_rels/workbook.xml.rels"],
      ["tables/table1.xml", "tables/costs.xml", relationships],
      ["drawings/drawing1.xml", "drawings/my-drawing.xml", relationships],
      ["media/image1.png", "media/my-image.png", "xl/drawings/_rels/drawing1.xml.rels"],
      ["sharedStrings.xml", "SharedStrings.xml", "xl/_rels/workbook.xml.rels"],
      ["styles.xml", "Styles.xml", "xl/_rels/workbook.xml.rels"],
    ] as const) {
      const relationshipPart = (name: string) =>
        `xl/${name.replace(/\/([^/]+)$/, "/_rels/$1.rels")}`;
      await expect(
        SpreadsheetFile.importXlsx(
          await editXlsx(
            bytes,
            {
              [part]: (xml) => xml.replace(from, to),
              "[Content_Types].xml": (xml) => xml.replace(from, to),
            },
            { [`xl/${from}`]: `xl/${to}`, [relationshipPart(from)]: relationshipPart(to) },
          ),
        ),
      ).rejects.toMatchObject({ code: "invalid-package", entryName: `xl/${to}` });
    }

    // Elements with a namespace prefix are valid, but ExcelJS cannot read them.
    await expect(
      SpreadsheetFile.importXlsx(
        await editXlsx(bytes, {
          "xl/worksheets/sheet1.xml": () =>
            '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData/></x:worksheet>',
        }),
      ),
    ).rejects.toBeInstanceOf(SpreadsheetSecurityError);
  });

  test("opens workbooks with a thumbnail and printer settings, and reports both", async () => {
    const { bytes, relationships } = await linkedXlsx();
    const printerType =
      "application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings";
    const withParts = (
      thumbnailType = "image/jpeg",
      binType = printerType,
      thumbnailTarget = "docProps/thumbnail.jpeg",
      printerTarget = "../printerSettings/printerSettings1.bin",
    ) =>
      editXlsx(
        bytes,
        {
          "[Content_Types].xml": (xml) =>
            xml
              .replace(/<Default Extension="(?:jpe?g|bin)"[^>]*>/g, "")
              .replace(
                "</Types>",
                `<Default Extension="jpeg" ContentType="${thumbnailType}"/><Default Extension="bin" ContentType="${binType}"/></Types>`,
              ),
          "_rels/.rels": (xml) =>
            xml.replace(
              "</Relationships>",
              `<Relationship Id="thumb" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="${thumbnailTarget}"/></Relationships>`,
            ),
          [relationships]: (xml) =>
            xml.replace(
              "</Relationships>",
              `<Relationship Id="printer" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/printerSettings" Target="${printerTarget}"/></Relationships>`,
            ),
        },
        {},
        {
          "docProps/thumbnail.jpeg": new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          "xl/printerSettings/printerSettings1.bin": new Uint8Array([1, 2, 3]),
        },
      );

    const imported = await SpreadsheetFile.importXlsx(await withParts());
    const plain = await SpreadsheetFile.importXlsx(bytes);
    expect(JSON.stringify(imported.worksheets.getItem("S").getRange("A1:D4").values)).toBe(
      JSON.stringify(plain.worksheets.getItem("S").getRange("A1:D4").values),
    );
    const parts = SpreadsheetFile.fidelityReport(imported).flatMap((issue) => issue.parts ?? []);
    expect(parts).toContain("docProps/thumbnail.jpeg");
    expect(parts).toContain("xl/printerSettings/printerSettings1.bin");
    await expect(
      SpreadsheetFile.importXlsx(await withParts(), { unsupportedContent: "error" }),
    ).rejects.toBeInstanceOf(SpreadsheetFidelityError);

    for (const hostile of [
      withParts("image/svg+xml"),
      withParts("text/plain"),
      withParts("image/jpeg", "application/vnd.ms-office.activeX"),
      withParts("image/jpeg", "application/octet-stream"),
      withParts("image/jpeg", printerType, "https://example.com/thumbnail.jpeg"),
      withParts("image/jpeg", printerType, "xl/printerSettings/printerSettings1.bin"),
      withParts("image/jpeg", printerType, undefined, "../../docProps/thumbnail.jpeg"),
    ]) {
      await expect(SpreadsheetFile.importXlsx(await hostile)).rejects.toBeInstanceOf(
        SpreadsheetSecurityError,
      );
    }
    for (const name of ["xl/printerSettings/run.exe", "xl/other/printerSettings1.bin"]) {
      await expect(
        SpreadsheetFile.importXlsx(await editXlsx(bytes, {}, {}, { [name]: new Uint8Array([1]) })),
      ).rejects.toBeInstanceOf(SpreadsheetSecurityError);
    }
  });

  test("imports a picture stored with the shorter JPEG extension", async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet("S");
    const imageId = source.addImage({ base64: ONE_PIXEL_JPEG, extension: "jpeg" });
    sheet.addImage(imageId, { tl: { col: 1, row: 1 }, ext: { width: 4, height: 4 } });
    const imported = await SpreadsheetFile.importXlsx(
      await editXlsx(
        new Uint8Array(await source.xlsx.writeBuffer()),
        {
          "[Content_Types].xml": (xml) =>
            xml
              .replace(/<Default Extension="jpe?g"[^>]*>/g, "")
              .replace("</Types>", '<Default Extension="jpg" ContentType="image/jpeg"/></Types>'),
          "xl/drawings/_rels/drawing1.xml.rels": (xml) => xml.replace("image1.jpeg", "image1.jpg"),
        },
        { "xl/media/image1.jpeg": "xl/media/image1.jpg" },
      ),
    );
    expect(
      imported.worksheets.getItem("S").images.items.map((image) => image.config.contentType),
    ).toEqual(["image/jpeg"]);
  });

  test("names what the stored copy leaves out, and nothing for a plain workbook", async () => {
    type Sheet = ExcelJS.Worksheet;
    const leftOut = async (
      build: (sheet: Sheet, workbook: ExcelJS.Workbook) => void,
      edit: (bytes: Uint8Array) => Promise<Uint8Array> = async (bytes) => bytes,
    ): Promise<readonly string[]> => {
      const source = new ExcelJS.Workbook();
      const sheet = source.addWorksheet("S");
      sheet.getCell("A1").value = "Name";
      sheet.getCell("B1").value = 2;
      sheet.getCell("C1").value = { formula: "B1*2", result: 4 };
      build(sheet, source);
      const bytes = await edit(new Uint8Array(await source.xlsx.writeBuffer()));
      return leftOutOnImport(await SpreadsheetFile.importXlsx(bytes));
    };
    const otherDefaultFont = (bytes: Uint8Array): Promise<Uint8Array> =>
      editXlsx(bytes, {
        "xl/styles.xml": (xml) => {
          const edited = xml.replace('<name val="Calibri"/>', '<name val="Arial"/>');
          expect(edited).not.toBe(xml);
          return edited;
        },
      });
    const picture = (sheet: Sheet, workbook: ExcelJS.Workbook): void => {
      const id = workbook.addImage({ base64: ONE_PIXEL_JPEG, extension: "jpeg" });
      sheet.addImage(id, { tl: { col: 1, row: 1 }, ext: { width: 4, height: 4 } });
    };
    const textBox = (bytes: Uint8Array): Promise<Uint8Array> =>
      editXlsx(bytes, {
        "xl/drawings/drawing1.xml": (xml) =>
          xml.replace(
            "</xdr:wsDr>",
            '<xdr:absoluteAnchor><xdr:pos x="0" y="0"/><xdr:ext cx="9525" cy="9525"/><xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="9" name="Box"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr><xdr:spPr/></xdr:sp><xdr:clientData/></xdr:absoluteAnchor></xdr:wsDr>',
          ),
      });

    expect(await leftOut(() => {})).toEqual([]);
    expect(await leftOut(() => {}, otherDefaultFont)).toEqual([]);
    expect(await leftOut(picture, textBox)).toEqual(["pictures", "shapes"]);
    expect(
      await leftOut(
        () => {},
        (bytes) =>
          editXlsx(bytes, {
            "xl/worksheets/sheet1.xml": (xml) =>
              xml.replace(
                "</sheetData>",
                '</sheetData><hyperlinks><hyperlink ref="A1" location="S!B1"/></hyperlinks>',
              ),
          }),
      ),
    ).toEqual(["clickable_links"]);
    const yellow: ExcelJS.Fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFFFF00" },
    };
    const cases: ReadonlyArray<readonly [string, (sheet: Sheet, book: ExcelJS.Workbook) => void]> =
      [
        [
          "table_features",
          (sheet) =>
            sheet.addTable({ name: "T", ref: "E1", columns: [{ name: "Head" }], rows: [[1]] }),
        ],
        ["comments", (sheet) => (sheet.getCell("A1").note = "Check this")],
        ["pictures", picture],
        ["formatting", (sheet) => (sheet.getCell("A1").font = { bold: true })],
        ["formatting", (sheet) => (sheet.getCell("B1").numFmt = "0.00%")],
        ["formatting", (sheet) => (sheet.getCell("B1").fill = yellow)],
        ["formatting", (sheet) => (sheet.getCell("B1").border = { top: { style: "thin" } })],
        ["formatting", (sheet) => (sheet.getCell("A1").alignment = { horizontal: "center" })],
        ["formatting", (sheet) => (sheet.getCell("B9").fill = yellow)],
        ["formatting", (sheet) => Object.assign(sheet.getRow(9), { height: 15, fill: yellow })],
        ["formatting", (sheet) => (sheet.getColumn(9).fill = yellow)],
        ["formatting", (sheet) => (sheet.properties.tabColor = { argb: "FFFF0000" })],
        ["formatting", (sheet) => (sheet.views = [{ state: "normal", showGridLines: false }])],
        ["merged_cells", (sheet) => sheet.mergeCells("A3:B3")],
        ["filters", (sheet) => (sheet.autoFilter = "A1:C1")],
        ["protection", (sheet) => void sheet.protect("", {})],
        ["page_setup", (sheet) => (sheet.headerFooter.oddFooter = "Page &P")],
        ["page_setup", (sheet) => (sheet.pageSetup.orientation = "landscape")],
        ["page_setup", (sheet) => (sheet.pageSetup.printArea = "A1:B2")],
        ["page_setup", (sheet) => sheet.getRow(1).addPageBreak()],
        ["named_ranges", (_sheet, workbook) => workbook.definedNames.add("S!$A$1", "Total")],
        ["groups", (sheet) => (sheet.getRow(1).outlineLevel = 1)],
        ["groups", (sheet) => (sheet.getColumn(2).outlineLevel = 1)],
        ["frozen_panes", (sheet) => (sheet.views = [{ state: "frozen", ySplit: 1 }])],
        [
          "input_rules",
          (sheet) =>
            (sheet.getCell("A5").dataValidation = {
              type: "list",
              allowBlank: true,
              formulae: ['"Yes,No"'],
            }),
        ],
        ["hidden_state", (sheet) => (sheet.getRow(1).hidden = true)],
        ["hidden_state", (sheet) => (sheet.getColumn(2).hidden = true)],
        [
          "hidden_state",
          (_sheet, workbook) => workbook.addWorksheet("Hidden", { state: "hidden" }).id,
        ],
        ["formulas", (sheet) => sheet.fillFormula("D1:D3", "B1*2", [4, 0, 0])],
      ];
    for (const [index, [kind, build]] of cases.entries()) {
      expect([index, await leftOut(build)]).toEqual([index, [kind]]);
    }
  });

  test("imports a merged value once", async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet("S");
    sheet.getCell("A1").value = 5;
    sheet.getCell("A1").font = { bold: true };
    sheet.mergeCells("A1:B2");
    sheet.getCell("D1").value = { formula: "SUM(A1:B2)", result: 5 };
    const bytes = new Uint8Array(await source.xlsx.writeBuffer());

    const imported = await SpreadsheetFile.importXlsx(new Blob([bytes]));
    const importedSheet = imported.worksheets.getItem("S");
    expect(importedSheet.getRange("A1:D2").values).toEqual([
      [5, null, null, 5],
      [null, null, null, null],
    ]);
    expect(importedSheet.cellData(1, 1).format.font?.bold).toBe(true);
    expect([...importedSheet.mergeRegions()]).toHaveLength(1);
  });

  test("rounds row heights to whole pixels", async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet("S");
    for (const [index, points] of [14.4, 15.6, 18.75, 28.8, 0.2].entries()) {
      sheet.getRow(index + 1).height = points;
      sheet.getCell(index + 1, 1).value = index;
    }
    const bytes = new Uint8Array(await source.xlsx.writeBuffer());

    const imported = await SpreadsheetFile.importXlsx(new Blob([bytes]));
    expect([...imported.worksheets.getItem("S").rowHeightEntries()]).toEqual([
      [0, 19],
      [1, 21],
      [2, 25],
      [3, 38],
      [4, 1],
    ]);
  });

  test("round-trips formulas, styles, structure, tables, validation, and images", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Summary");
    sheet.getRange("A1:C3").values = [
      ["Month", "Revenue", "Double"],
      ["Jan", 120, null],
      ["Feb", 140, null],
    ];
    sheet.getRange("C2").formulas = [["=B2*2"]];
    sheet.getRange("C2:C3").fillDown();
    sheet.getRange("A1:C1").format = {
      fill: "#0f766e",
      font: { name: "Arial", size: 14, bold: true, color: "#ffffff" },
      borders: { preset: "all", style: "thin", color: "#134e4a" },
      horizontalAlignment: "center",
    };
    sheet.getRange("B2:C3").format.numberFormat = "$#,##0";
    sheet.getRange("A2").dataValidation = {
      rule: { type: "list", values: ["Jan", "Feb", "Mar"], allowBlank: false },
    };
    sheet.getRange("B2:B3").conditionalFormats.add("cellIs", {
      operator: "greaterThan",
      formula: 100,
      format: { fill: "#DCFCE7", font: { bold: true, color: "#166534" } },
    });
    sheet.getRange("A1:C1").format.rowHeightPx = 32;
    sheet.getRange("A1:A3").format.columnWidthPx = 140;
    sheet.freezePanes.freezeRows(1);
    sheet.tables.add("A1:C3", true, "RevenueTable");
    sheet.images.add({
      dataUrl: ONE_PIXEL_PNG,
      contentType: "image/png",
      anchor: {
        from: { row: 4, col: 0, rowOffsetPx: 3, colOffsetPx: 4 },
        extent: { widthPx: 16, heightPx: 16 },
      },
    });

    const file = await SpreadsheetFile.exportXlsx(workbook, {
      fileName: "summary.xlsx",
    });
    expect(file.name).toBe("summary.xlsx");
    expect(file.type).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(Array.from(new Uint8Array(await file.arrayBuffer()).subarray(0, 4))).toEqual([
      0x50, 0x4b, 0x03, 0x04,
    ]);

    const imported = await SpreadsheetFile.importXlsx(file);
    const importedSheet = imported.worksheets.getItem("Summary");
    expect(importedSheet.getRange("A1:C3").formulas).toEqual([
      [null, null, null],
      [null, null, "=B2*2"],
      [null, null, "=B3*2"],
    ]);
    expect(importedSheet.getRange("A1:C3").values).toEqual([
      ["Month", "Revenue", "Double"],
      ["Jan", 120, 240],
      ["Feb", 140, 280],
    ]);
    expect(importedSheet.cellData(0, 0).format.fill).toBe("#0F766E");
    expect(importedSheet.cellData(0, 0).format.font?.bold).toBe(true);
    expect(importedSheet.cellData(1, 1).format.numberFormat).toBe("$#,##0");
    expect(importedSheet.freezePanes.snapshot()).toEqual({
      rows: 1,
      columns: 0,
    });
    expect(importedSheet.tables.items.map((table) => table.name)).toEqual(["RevenueTable"]);
    expect(importedSheet.dataValidations.get(importedSheet.getRange("A2").address)?.rule.type).toBe(
      "list",
    );
    expect(
      importedSheet.dataValidations.get(importedSheet.getRange("A2").address)?.rule.values,
    ).toEqual(["Jan", "Feb", "Mar"]);
    expect(importedSheet.conditionalFormattings.all()).toEqual([
      expect.objectContaining({
        range: importedSheet.getRange("B2:B3").address,
        ruleType: "cellIs",
        config: expect.objectContaining({
          operator: "greaterThan",
          formula: 100,
        }),
      }),
    ]);
    expect(importedSheet.images.items).toHaveLength(1);
    expect(importedSheet.images.items[0]?.config.contentType).toBe("image/png");
    expect(importedSheet.images.items[0]?.config.anchor.from.rowOffsetPx).toBeCloseTo(3, 4);
    expect(importedSheet.images.items[0]?.config.anchor.from.colOffsetPx).toBeCloseTo(4, 2);
  });

  test("requires explicit loss for threaded comment metadata and preserves note text", async () => {
    const workbook = Workbook.create();
    workbook.comments.setSelf({ displayName: "Reviewer" });
    const sheet = workbook.worksheets.add("Comments");
    const thread = workbook.comments.addThread({ cell: sheet.getRange("A1") }, "Confirm source");
    thread.addReply("Confirmed");
    thread.resolve();

    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "comment-thread-not-exportable" })],
    });
    const exported = await SpreadsheetFile.exportXlsx(workbook, {
      unsupportedContent: "discard",
    });
    const imported = await SpreadsheetFile.importXlsx(exported);
    expect(imported.comments.items).toHaveLength(1);
    expect(imported.comments.items[0]?.comments[0]?.text).toBe("Confirm source\n\nConfirmed");
  });

  test("requires explicit loss for image accessibility metadata ExcelJS cannot author", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Images");
    sheet.images.add({
      dataUrl: ONE_PIXEL_PNG,
      contentType: "image/png",
      alt: "Status indicator",
      anchor: {
        from: { row: 0, col: 0 },
        extent: { widthPx: 16, heightPx: 16 },
      },
    });
    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "image-metadata-not-exportable" })],
    });
    expect(
      (
        await SpreadsheetFile.exportXlsx(workbook, {
          unsupportedContent: "discard",
        })
      ).size,
    ).toBeGreaterThan(1_000);
  });

  test("binds portable source envelopes to exact bytes, metadata, and model projection", async () => {
    const source = Workbook.create();
    source.worksheets.add("Bound").getRange("A1").values = [["original"]];
    const plain = new Uint8Array(await (await SpreadsheetFile.exportXlsx(source)).arrayBuffer());
    const withOpaque = appendStoredZipEntry(
      plain,
      "customXml/item1.xml",
      new TextEncoder().encode('<custom xmlns="urn:opengeni:test">safe inert data</custom>'),
    );
    const imported = await SpreadsheetFile.importXlsx(withOpaque);
    expect(SpreadsheetFile.fidelityReport(imported)).toEqual([
      expect.objectContaining({
        code: "content-preserved-in-source",
        feature: "opaque-ooxml",
        parts: ["customXml/item1.xml"],
        features: ["custom-xml"],
      }),
    ]);
    const firstEnvelope = SpreadsheetFile.lossPreservationEnvelope(imported)!;

    firstEnvelope.sourceBytes[0] = firstEnvelope.sourceBytes[0]! ^ 0xff;
    (firstEnvelope.opaqueContent.parts as string[]).length = 0;
    expect(
      new Uint8Array(await (await SpreadsheetFile.exportXlsx(imported)).arrayBuffer()),
    ).toEqual(Uint8Array.from(withOpaque));

    const envelope = SpreadsheetFile.lossPreservationEnvelope(imported)!;
    const restored = Workbook.fromJSON(imported.toJSON());
    const wrongBytes = {
      ...envelope,
      sourceBytes: envelope.sourceBytes.slice(),
    };
    wrongBytes.sourceBytes[0] = wrongBytes.sourceBytes[0]! ^ 0xff;
    await expect(
      SpreadsheetFile.attachLossPreservationEnvelope(restored, wrongBytes),
    ).rejects.toMatchObject({ code: "invalid-package" });

    await expect(
      SpreadsheetFile.attachLossPreservationEnvelope(restored, {
        ...envelope,
        opaqueContent: {
          ...envelope.opaqueContent,
          features: [...envelope.opaqueContent.features, "invented-feature"],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid-package" });

    await expect(
      SpreadsheetFile.attachLossPreservationEnvelope(restored, {
        ...envelope,
        modelDigest: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "invalid-package" });
  });

  test("emits deterministic XLSX bytes and survives repeated edit cycles", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Cycle");
    sheet.getRange("A1:B3").values = [
      ["Input", "Double"],
      [2, null],
      [3, null],
    ];
    sheet.getRange("B2").formulas = [["=A2*2"]];
    sheet.getRange("B2:B3").fillDown();
    sheet.getRange("A1:B1").format = { fill: "#123456", font: { bold: true } };

    const first = new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());
    const second = new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());
    expect(second).toEqual(first);
    expect(zipTimestamps(first)).toEqual([{ time: 0, date: 0x21 }]);

    const editedOnce = await SpreadsheetFile.importXlsx(first);
    expect(SpreadsheetFile.fidelityReport(editedOnce)).toEqual([]);
    editedOnce.worksheets.getItem("Cycle").getRange("A2").values = [[5]];
    const once = await SpreadsheetFile.exportXlsx(editedOnce);
    const editedTwice = await SpreadsheetFile.importXlsx(once);
    editedTwice.worksheets.getItem("Cycle").getRange("A3").values = [[7]];
    const twice = await SpreadsheetFile.importXlsx(await SpreadsheetFile.exportXlsx(editedTwice));
    expect(twice.worksheets.getItem("Cycle").getRange("A1:B3").values).toEqual([
      ["Input", "Double"],
      [5, 10],
      [7, 14],
    ]);
    expect(twice.worksheets.getItem("Cycle").cellData(0, 0).format.fill).toBe("#123456");
  });

  test("never silently drops editable chart OOXML", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Data");
    sheet.getRange("A1:B2").values = [
      ["Month", "Revenue"],
      ["Jan", 100],
    ];
    const plain = new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());
    const withChartPart = appendStoredZipEntry(
      plain,
      "xl/charts/chart1.xml",
      new TextEncoder().encode(
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>',
      ),
    );

    const imported = await SpreadsheetFile.importXlsx(withChartPart);
    expect(SpreadsheetFile.fidelityReport(imported)).toEqual([
      expect.objectContaining({
        code: "editable-chart-preserved",
        severity: "warning",
        parts: ["xl/charts/chart1.xml"],
      }),
    ]);
    const unchanged = new Uint8Array(
      await (await SpreadsheetFile.exportXlsx(imported)).arrayBuffer(),
    );
    expect(unchanged).toEqual(Uint8Array.from(withChartPart));

    const envelope = SpreadsheetFile.lossPreservationEnvelope(imported);
    expect(envelope).not.toBeNull();
    const restored = Workbook.fromJSON(imported.toJSON());
    await SpreadsheetFile.attachLossPreservationEnvelope(restored, envelope!);
    expect(
      new Uint8Array(await (await SpreadsheetFile.exportXlsx(restored)).arrayBuffer()),
    ).toEqual(Uint8Array.from(withChartPart));
    const reorderedEnvelope = {
      ...envelope!,
      opaqueContent: {
        ...envelope!.opaqueContent,
        parts: [...envelope!.opaqueContent.parts].reverse(),
      },
    };
    const reorderedRestored = Workbook.fromJSON(imported.toJSON());
    await SpreadsheetFile.attachLossPreservationEnvelope(reorderedRestored, reorderedEnvelope);
    expect(
      new Uint8Array(await (await SpreadsheetFile.exportXlsx(reorderedRestored)).arrayBuffer()),
    ).toEqual(Uint8Array.from(withChartPart));
    const unrelated = Workbook.create();
    unrelated.worksheets.add("Other").getRange("A1").values = [["different"]];
    await expect(
      SpreadsheetFile.attachLossPreservationEnvelope(unrelated, envelope!),
    ).rejects.toMatchObject({ code: "invalid-package" });

    let reads = 0;
    const hostile = { ...envelope! };
    Object.defineProperty(hostile, "opaqueContent", {
      enumerable: true,
      get() {
        reads += 1;
        return envelope!.opaqueContent;
      },
    });
    await expect(SpreadsheetFile.attachLossPreservationEnvelope(restored, hostile)).rejects.toThrow(
      /plain data/i,
    );
    expect(reads).toBe(0);

    imported.worksheets.getItem("Data").getRange("B2").values = [[101]];
    await expect(SpreadsheetFile.exportXlsx(imported)).rejects.toBeInstanceOf(
      SpreadsheetFidelityError,
    );
    const explicitLoss = await SpreadsheetFile.exportXlsx(imported, {
      unsupportedContent: "discard",
    });
    expect(explicitLoss.size).toBeGreaterThan(1_000);
  });

  test("rejects agent-created editable charts unless loss is explicit", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Data");
    sheet.getRange("A1:B2").values = [
      ["Month", "Revenue"],
      ["Jan", 100],
    ];
    sheet.charts.add("bar", sheet.getRange("A1:B2"));

    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "editable-chart-not-exportable" })],
    });
    expect(
      (
        await SpreadsheetFile.exportXlsx(workbook, {
          unsupportedContent: "discard",
        })
      ).size,
    ).toBeGreaterThan(1_000);
  });

  test("preserves imported sparkline OOXML exactly and requires explicit loss after edits", async () => {
    const plain = await plainXlsx();
    const sparklinePart = "xl/worksheets/sparklineFixture.xml";
    const withSparklines = appendStoredZipEntry(
      plain,
      sparklinePart,
      new TextEncoder().encode(
        '<worksheet xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><extLst><ext><x14:sparklineGroups><x14:sparklineGroup/></x14:sparklineGroups></ext></extLst></worksheet>',
      ),
    );

    const imported = await SpreadsheetFile.importXlsx(withSparklines);
    expect(SpreadsheetFile.fidelityReport(imported)).toEqual([
      expect.objectContaining({
        code: "sparkline-preserved",
        severity: "warning",
        feature: "sparkline",
        parts: [sparklinePart],
      }),
    ]);
    expect(
      new Uint8Array(await (await SpreadsheetFile.exportXlsx(imported)).arrayBuffer()),
    ).toEqual(Uint8Array.from(withSparklines));
    expect(SpreadsheetFile.lossPreservationEnvelope(imported)?.opaqueContent.parts).toContain(
      sparklinePart,
    );

    await expect(
      SpreadsheetFile.importXlsx(withSparklines, {
        unsupportedContent: "error",
      }),
    ).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "sparkline-not-exportable" })],
    });

    imported.worksheets.getItem("Sheet1").getRange("A1").values = [["changed"]];
    await expect(SpreadsheetFile.exportXlsx(imported)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "sparkline-not-exportable" })],
    });
    expect(
      (
        await SpreadsheetFile.exportXlsx(imported, {
          unsupportedContent: "discard",
        })
      ).size,
    ).toBeGreaterThan(1_000);
  });

  test("requires explicit loss before exporting model-authored sparklines", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Trends");
    sheet.getRange("A1:C1").values = [[1, 2, 3]];
    sheet.getRange("D1").sparklines.add("line", "A1:C1");

    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
      issues: [expect.objectContaining({ code: "sparkline-not-exportable" })],
    });
    const discarded = await SpreadsheetFile.exportXlsx(workbook, {
      unsupportedContent: "discard",
    });
    const imported = await SpreadsheetFile.importXlsx(discarded);
    expect(imported.worksheets.getItem("Trends").sparklineGroups.items).toHaveLength(0);
    expect(imported.worksheets.getItem("Trends").getRange("A1:C1").values).toEqual([[1, 2, 3]]);
  });
});

describe("XLSX security preflight", () => {
  // The names are written out here on purpose: a name dropped from the source must fail.
  test("refuses every active or externally connected element", () => {
    const inspect = (path: string, xml: string) => () =>
      inspectXml(xml, path, DEFAULT_XLSX_IMPORT_LIMITS, new Map([[path, path]]));
    const sheet = "xl/worksheets/sheet1.xml";
    for (const name of [
      "oleObject",
      "oleObjects",
      "controls",
      "control",
      "activeX",
      "externalLink",
      "externalData",
      "connection",
      "connections",
      "queryTable",
      "webExtension",
    ])
      expect(inspect(sheet, `<x><${name}/></x>`)).toThrow(
        "Active or externally connected OOXML is unsupported",
      );
    expect(inspect(sheet, "<x><sheetData/></x>")).not.toThrow();

    const vml = "xl/drawings/vmlDrawing1.vml";
    for (const element of ["<imagedata/>", "<OLEObject/>", '<shape href="a"/>', '<shape src="a"/>'])
      expect(inspect(vml, `<x>${element}</x>`)).toThrow(
        "Active or linked VML content is unsupported",
      );
    expect(inspect(vml, '<x><shape id="a"/></x>')).not.toThrow();
  });

  test("names every feature an edited export would lose", () => {
    const detect = (
      path: string,
      name: string,
      attributes: Record<string, string> = {},
      parents: string[] = [],
    ) => {
      const features = new Set<string>();
      detectOpaqueXmlFeature(
        path,
        name,
        new Map(Object.entries(attributes)),
        [...parents, name],
        features,
      );
      return [...features];
    };
    const sheet = "xl/worksheets/sheet1.xml";
    const styles = "xl/styles.xml";
    const table = "xl/tables/table1.xml";
    const drawing = "xl/drawings/drawing1.xml";
    const theme = "xl/theme/theme1.xml";

    for (const name of [
      "hyperlinks",
      "hyperlink",
      "sheetProtection",
      "protectedRanges",
      "autoFilter",
      "sortState",
      "printOptions",
      "headerFooter",
      "rowBreaks",
      "colBreaks",
      "selection",
    ])
      expect(detect(sheet, name)).toEqual([`worksheet-${name}`]);
    for (const name of ["hidden", "outlineLevel", "collapsed", "s", "customFormat"])
      expect(detect(sheet, "row", { [name]: "1" })).toEqual(["row-metadata"]);
    for (const name of ["hidden", "outlineLevel", "collapsed", "style", "bestFit"])
      expect(detect(sheet, "col", { [name]: "1" })).toEqual(["column-metadata"]);
    expect(detect(sheet, "sheetView", { zoomScale: "80" })).toEqual(["worksheet-view-state"]);
    expect(detect(sheet, "pane", { state: "split" })).toEqual(["worksheet-pane-state"]);
    expect(detect(sheet, "pane", { activePane: "topRight" })).toEqual(["worksheet-pane-state"]);
    for (const name of [
      "gradientFill",
      "protection",
      "vertical",
      "horizontal",
      "strike",
      "outline",
      "shadow",
      "condense",
      "extend",
      "vertAlign",
    ])
      expect(detect(styles, name)).toEqual(["advanced-cell-styles"]);
    for (const name of [
      "indexed",
      "auto",
      "textRotation",
      "indent",
      "shrinkToFit",
      "readingOrder",
      "justifyLastLine",
      "relativeIndent",
      "diagonalUp",
      "diagonalDown",
      "theme",
    ])
      expect(detect(styles, "xf", { [name]: "2" })).toEqual(["advanced-cell-styles"]);
    for (const name of ["calculatedColumnFormula", "totalsRowFormula", "sortState", "filterColumn"])
      expect(detect(table, name)).toEqual(["advanced-table-semantics"]);
    for (const name of ["sp", "grpSp", "cxnSp", "graphicFrame", "absoluteAnchor", "twoCellAnchor"])
      expect(detect(drawing, name)).toEqual(["drawing-objects"]);

    const officeColors = {
      dk1: "000000",
      lt1: "FFFFFF",
      dk2: "1F497D",
      lt2: "EEECE1",
      accent1: "4F81BD",
      accent2: "C0504D",
      accent3: "9BBB59",
      accent4: "8064A2",
      accent5: "4BACC6",
      accent6: "F79646",
      hlink: "0000FF",
      folHlink: "800080",
    };
    for (const [role, color] of Object.entries(officeColors)) {
      expect(detect(theme, "srgbClr", { val: color }, ["clrScheme", role])).toEqual([]);
      expect(detect(theme, "srgbClr", { val: "123456" }, ["clrScheme", role])).toEqual([
        "workbook-theme",
      ]);
    }

    expect(detect(sheet, "c", { r: "A1" })).toEqual([]);
    expect(detect(sheet, "row", { r: "1", ht: "20" })).toEqual([]);
    expect(detect(sheet, "sheetView", { workbookViewId: "0", showGridLines: "0" })).toEqual([]);
    expect(detect(sheet, "pane", { xSplit: "1", ySplit: "1", state: "frozen" })).toEqual([]);
    expect(detect(styles, "color", { theme: "1" })).toEqual([]);
    expect(detect(drawing, "oneCellAnchor")).toEqual([]);
  });

  test("rejects active content, OLE embeddings, and external relationships before ExcelJS", async () => {
    const plain = await plainXlsx();
    const macro = appendStoredZipEntry(plain, "xl/vbaProject.bin", new Uint8Array([1, 2, 3]));
    await expect(SpreadsheetFile.importXlsx(macro)).rejects.toMatchObject({
      name: "SpreadsheetSecurityError",
      code: "active-content",
      entryName: "xl/vbaProject.bin",
    });

    const ole = appendStoredZipEntry(plain, "xl/embeddings/oleObject1.bin", new Uint8Array([1]));
    await expect(SpreadsheetFile.importXlsx(ole)).rejects.toMatchObject({
      code: "active-content",
    });

    const relationships = new TextEncoder().encode(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="attachedTemplate" Target="https://example.invalid/template" TargetMode="External"/></Relationships>',
    );
    const external = appendStoredZipEntry(
      plain,
      "xl/worksheets/_rels/unsafe.xml.rels",
      relationships,
    );
    await expect(SpreadsheetFile.importXlsx(external)).rejects.toMatchObject({
      code: "external-relationship",
      entryName: "xl/worksheets/_rels/unsafe.xml.rels",
    });
  });

  test("rejects entity declarations, encrypted entries, and configurable limit violations", async () => {
    const plain = await plainXlsx();
    const entity = appendStoredZipEntry(
      plain,
      "xl/unsafe.xml",
      new TextEncoder().encode(
        '<!DOCTYPE x [<!ENTITY ex SYSTEM "file:///etc/passwd">]><x>&ex;</x>',
      ),
    );
    await expect(SpreadsheetFile.importXlsx(entity)).rejects.toMatchObject({
      code: "unsafe-xml",
      entryName: "xl/unsafe.xml",
    });

    const encrypted = markFirstEntryEncrypted(plain);
    await expect(SpreadsheetFile.importXlsx(encrypted)).rejects.toMatchObject({
      code: "encrypted-content",
    });

    await expect(
      SpreadsheetFile.importXlsx(plain, {
        limits: { compressedBytes: plain.byteLength - 1 },
      }),
    ).rejects.toBeInstanceOf(SpreadsheetSecurityError);
    let hostileReads = 0;
    class HostileBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> {
        hostileReads += 1;
        return await super.arrayBuffer();
      }
    }
    await expect(
      SpreadsheetFile.importXlsx(new HostileBlob([Uint8Array.from(plain).buffer]), {
        limits: { compressedBytes: plain.byteLength - 1 },
      }),
    ).rejects.toMatchObject({ code: "limit-exceeded" });
    expect(hostileReads).toBe(0);
    await expect(
      SpreadsheetFile.importXlsx(plain, { limits: { entries: 1 } }),
    ).rejects.toMatchObject({ code: "limit-exceeded" });
  });

  test("never emits remote-fetching formulas or unsafe image sources", async () => {
    for (const formula of [
      '=WEBSERVICE("https://example.invalid")',
      '=HYPERLINK(CHAR(104)&"ttps://example.invalid","open")',
      "=cmd|' /c calc'!A1",
      "='[external.xlsx]Sheet1'!A1",
      '=STOCKHISTORY("MSFT")',
    ]) {
      const formulaWorkbook = Workbook.create();
      formulaWorkbook.worksheets.add("Sheet1").getRange("A1").formulas = [[formula]];
      await expect(SpreadsheetFile.exportXlsx(formulaWorkbook)).rejects.toMatchObject({
        code: "active-content",
      });
    }

    const imageWorkbook = Workbook.create();
    const imageSheet = imageWorkbook.worksheets.add("Sheet1");
    expect(() =>
      imageSheet.images.add({
        dataUrl: "https://example.invalid/remote.png",
        contentType: "image/png",
        anchor: {
          from: { row: 0, col: 0 },
          extent: { widthPx: 10, heightPx: 10 },
        },
      }),
    ).toThrow(InvalidSpreadsheetImageError);

    const bypassedItems = imageSheet.images.items as unknown as Array<{
      config: {
        dataUrl: string;
        contentType: string;
        anchor: {
          from: { row: number; col: number };
          extent: { widthPx: number; heightPx: number };
        };
      };
    }>;
    bypassedItems.push({
      config: {
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        contentType: "image/png",
        anchor: {
          from: { row: 0, col: 0 },
          extent: { widthPx: 10, heightPx: 10 },
        },
      },
    });
    await expect(SpreadsheetFile.exportXlsx(imageWorkbook)).rejects.toMatchObject({
      code: "active-content",
    });
  });

  test("parses formula text and relationship semantics instead of relying on denylist text", async () => {
    const plain = await plainXlsx();
    const activeFormulaParts = [
      '<worksheet><f>HYPE&#82;LINK(CHAR(104)&amp;"ttps://example.invalid","open")</f></worksheet>',
      '<worksheet xmlns:x="urn:test"><x:f>cmd|&apos; /c calc&apos;!A1</x:f></worksheet>',
      "<worksheet><f>&apos;[external.xlsx]Sheet1&apos;!A1</f></worksheet>",
      '<worksheet><definedName>STOCKHISTORY("MSFT")</definedName></worksheet>',
    ];
    for (const [index, xml] of activeFormulaParts.entries()) {
      await expect(
        SpreadsheetFile.importXlsx(
          appendStoredZipEntry(
            plain,
            `xl/worksheets/active-formula-${index}.xml`,
            new TextEncoder().encode(xml),
          ),
        ),
      ).rejects.toMatchObject({ code: "active-content" });
    }

    const disguisedOleRelationship = appendStoredZipEntry(
      plain,
      "xl/worksheets/_rels/sheet1.xml.rels",
      new TextEncoder().encode(
        '<?xml version="1.0"?><r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships"><r:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObj&#101;ct" Target="../styles.xml"/></r:Relationships>',
      ),
    );
    await expect(SpreadsheetFile.importXlsx(disguisedOleRelationship)).rejects.toMatchObject({
      code: "active-content",
      entryName: "xl/worksheets/_rels/sheet1.xml.rels",
    });

    const wrongTargetForSafeType = appendStoredZipEntry(
      plain,
      "xl/worksheets/_rels/sheet1.xml.rels",
      new TextEncoder().encode(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../styles.xml"/></Relationships>',
      ),
    );
    await expect(SpreadsheetFile.importXlsx(wrongTargetForSafeType)).rejects.toMatchObject({
      code: "active-content",
    });
  });

  test("rejects duplicate names, local metadata mismatches, overlaps, and checksum corruption", async () => {
    const plain = await plainXlsx();
    const duplicate = appendStoredZipEntry(
      plain,
      "[Content_Types].xml",
      new TextEncoder().encode("<Types/>"),
    );
    await expect(SpreadsheetFile.importXlsx(duplicate)).rejects.toMatchObject({
      code: "invalid-package",
    });

    const mismatched = plain.slice();
    const mismatchView = new DataView(mismatched.buffer);
    const first = centralEntries(mismatched)[0]!;
    const centralCompression = mismatchView.getUint16(first.centralOffset + 10, true);
    mismatchView.setUint16(first.localOffset + 8, centralCompression === 0 ? 8 : 0, true);
    await expect(SpreadsheetFile.importXlsx(mismatched)).rejects.toMatchObject({
      code: "invalid-package",
    });

    const corrupt = appendStoredZipEntry(plain, "xl/safe.xml", new TextEncoder().encode("<safe/>"));
    const corruptEntry = centralEntries(corrupt).find((entry) => entry.name === "xl/safe.xml")!;
    corrupt[localDataStart(corrupt, corruptEntry.localOffset)]! ^= 0xff;
    await expect(SpreadsheetFile.importXlsx(corrupt)).rejects.toMatchObject({
      code: "invalid-package",
      entryName: "xl/safe.xml",
    });

    let overlapping = appendStoredZipEntry(plain, "xl/a.dat", new Uint8Array([1]));
    overlapping = appendStoredZipEntry(overlapping, "xl/b.dat", new Uint8Array([2]));
    const overlappingView = new DataView(overlapping.buffer);
    const overlappingEntries = centralEntries(overlapping);
    const a = overlappingEntries.find((entry) => entry.name === "xl/a.dat")!;
    const b = overlappingEntries.find((entry) => entry.name === "xl/b.dat")!;
    const aDataStart = localDataStart(overlapping, a.localOffset);
    const expanded = b.localOffset - aDataStart + 1;
    overlappingView.setUint32(a.centralOffset + 20, expanded, true);
    overlappingView.setUint32(a.centralOffset + 24, expanded, true);
    overlappingView.setUint32(a.localOffset + 18, expanded, true);
    overlappingView.setUint32(a.localOffset + 22, expanded, true);
    await expect(SpreadsheetFile.importXlsx(overlapping)).rejects.toMatchObject({
      code: "invalid-package",
    });
  });

  test("bounds XML attributes and relationship counts per part and package", async () => {
    const plain = await plainXlsx();
    const attributes = Array.from({ length: 257 }, (_, index) => ` a${index}="x"`).join("");
    const excessiveAttributes = appendStoredZipEntry(
      plain,
      "xl/excessive-attributes.xml",
      new TextEncoder().encode(`<x${attributes}/>`),
    );
    await expect(SpreadsheetFile.importXlsx(excessiveAttributes)).rejects.toMatchObject({
      code: "limit-exceeded",
      entryName: "xl/excessive-attributes.xml",
    });

    const relationshipXml = new TextEncoder().encode(
      `<Relationships>${Array.from(
        { length: 4_097 },
        (_, index) => `<Relationship Id="r${index}" Target="target${index}"/>`,
      ).join("")}</Relationships>`,
    );
    const excessiveRelationships = appendStoredZipEntry(plain, "xl/too-many.rels", relationshipXml);
    await expect(SpreadsheetFile.importXlsx(excessiveRelationships)).rejects.toMatchObject({
      code: "limit-exceeded",
      entryName: "xl/too-many.rels",
    });
  });

  test("lets one sheet use the whole package's attribute budget", async () => {
    const rows = 5_100;
    const body = Array.from({ length: rows }, (_row, row) => {
      const cells = Array.from(
        { length: 20 },
        (_cell, column) =>
          `<c r="${String.fromCharCode(65 + column)}${row + 1}"><v>${row * 20 + column}</v></c>`,
      );
      return `<row r="${row + 1}">${cells.join("")}</row>`;
    });
    const large = await xlsxWithSheets([`<sheetData>${body.join("")}</sheetData>`]);
    const imported = await SpreadsheetFile.importXlsx(large);
    expect(imported.worksheets.getItem("Sheet1").getRange(`T${rows}`).values).toEqual([
      [rows * 20 - 1],
    ]);
    await expect(
      SpreadsheetFile.importXlsx(large, { limits: { xmlAttributes: 100_000 } }),
    ).rejects.toMatchObject({ code: "limit-exceeded" });
  });

  test("bounds compact XML node and worksheet-cell bombs before ExcelJS", async () => {
    const plain = await plainXlsx();
    const cells = Array.from(
      { length: 5 },
      (_, index) => `<c r="${String.fromCharCode(65 + index)}1"><v>${index}</v></c>`,
    ).join("");
    const bomb = appendStoredZipEntry(
      plain,
      "xl/worksheets/cell-bomb.xml",
      new TextEncoder().encode(`<worksheet><sheetData><row>${cells}</row></sheetData></worksheet>`),
    );
    await expect(
      SpreadsheetFile.importXlsx(bomb, {
        limits: { worksheetCellsPerPart: 4 },
      }),
    ).rejects.toMatchObject({
      code: "limit-exceeded",
      entryName: "xl/worksheets/cell-bomb.xml",
    });
    await expect(
      SpreadsheetFile.importXlsx(plain, {
        limits: { xmlElementsPerPart: 1_000_001 },
      }),
    ).rejects.toThrow(/hard safety cap/i);
  });

  test("bounds merged-cell and data-validation range areas before ExcelJS expands them", async () => {
    const plain = await plainXlsx();
    const worksheetPart = (name: string, body: string) =>
      [`xl/worksheets/${name}.xml`, `<worksheet><sheetData/>${body}</worksheet>`] as const;
    const withWorksheets = (...parts: ReadonlyArray<readonly [string, string]>) =>
      parts.reduce(
        (zip, [entryName, xml]) =>
          appendStoredZipEntry(zip, entryName, new TextEncoder().encode(xml)),
        plain,
      );
    const withWorksheet = (name: string, body: string) => withWorksheets(worksheetPart(name, body));
    const merges = (...refs: string[]) =>
      `<mergeCells count="${refs.length}">${refs.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
    const validation = (sqref: string) =>
      `<dataValidations count="1"><dataValidation type="whole" sqref="${sqref}">` +
      "<formula1>1</formula1></dataValidation></dataValidations>";
    const column = (letter: string) => `${letter}1:${letter}1048576`;

    // A few hundred bytes of XML that would otherwise cover the whole sheet.
    for (const [name, body] of [
      ["merge-bomb", merges("A1:XFD1048576")],
      ["validation-bomb", validation("A1:XFD1048576")],
      // Validations get four full columns; a fifth, as separate ranges or one range, is too many.
      ["five-columns", validation(["A", "B", "C", "D", "E"].map(column).join(" "))],
      ["five-column-range", validation("A1:E1048576")],
      ["four-columns-and-a-cell", validation(`A1:D1048576 E1`)],
    ] as const) {
      await expect(SpreadsheetFile.importXlsx(withWorksheet(name, body))).rejects.toMatchObject({
        code: "limit-exceeded",
        entryName: `xl/worksheets/${name}.xml`,
      });
    }
    await expect(
      SpreadsheetFile.importXlsx(withWorksheet("four-columns", validation("A1:D1048576"))),
    ).resolves.toBeInstanceOf(Workbook);

    // Merged areas are summed within a part against the worksheet-cell budget.
    const sixCells = withWorksheet("summed", merges("A1:B2", "D1:E1"));
    await expect(
      SpreadsheetFile.importXlsx(sixCells, { limits: { worksheetCellsPerPart: 5 } }),
    ).rejects.toMatchObject({ code: "limit-exceeded", entryName: "xl/worksheets/summed.xml" });
    await expect(
      SpreadsheetFile.importXlsx(sixCells, { limits: { worksheetCellsPerPart: 6 } }),
    ).resolves.toBeInstanceOf(Workbook);

    // Validation addresses use their own ceiling and do not spend the worksheet-cell budget.
    await expect(
      SpreadsheetFile.importXlsx(
        withWorksheet("separate", merges("A1:B2") + validation("D1 F1:F2 A1:B1048576")),
        { limits: { worksheetCellsPerPart: 5, worksheetCells: 5 } },
      ),
    ).resolves.toBeInstanceOf(Workbook);

    // Merges are also summed across worksheet parts against the package-wide cell budget.
    const twoParts = withWorksheets(
      worksheetPart("first", merges("A1:C1")),
      worksheetPart("second", merges("A1:A3")),
    );
    await expect(
      SpreadsheetFile.importXlsx(twoParts, { limits: { worksheetCells: 5 } }),
    ).rejects.toMatchObject({ code: "limit-exceeded", entryName: "xl/worksheets/second.xml" });

    // And validations across parts against the same four-column ceiling.
    const twoColumnParts = ["first", "second", "third"].map((name) =>
      worksheetPart(name, validation(`${column("A")} ${column("B")}`)),
    );
    await expect(
      SpreadsheetFile.importXlsx(withWorksheets(...twoColumnParts.slice(0, 2))),
    ).resolves.toBeInstanceOf(Workbook);
    await expect(
      SpreadsheetFile.importXlsx(withWorksheets(...twoColumnParts)),
    ).rejects.toMatchObject({ code: "limit-exceeded", entryName: "xl/worksheets/third.xml" });

    for (const body of [
      ...['ref="B2:A1"', 'ref="A1:"', 'ref="A0"', 'ref=""', ""].map(
        (reference) => `<mergeCells><mergeCell ${reference}/></mergeCells>`,
      ),
      validation("A1 B0"),
      '<dataValidations><dataValidation type="whole"/></dataValidations>',
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(withWorksheet("malformed", body)),
      ).rejects.toMatchObject({
        code: "invalid-package",
        entryName: "xl/worksheets/malformed.xml",
      });
    }
  });

  test("refuses row and column numbers no worksheet can have", async () => {
    for (const body of [
      '<cols><col min="1" max="16385" width="9"/></cols><sheetData/>',
      '<cols><col min="16385" max="16385" width="9"/></cols><sheetData/>',
      '<sheetData><row r="1048577"><c r="A1048577"><v>1</v></c></row></sheetData>',
    ]) {
      await expect(SpreadsheetFile.importXlsx(await xlsxWithSheets([body]))).rejects.toMatchObject({
        code: "limit-exceeded",
        message: expect.stringMatching(/^Worksheet (row|column) number exceeds the maximum of/),
      });
    }
  });

  test("limits how many columns all sheets reach together", async () => {
    const lastColumn = '<sheetData><row r="1"><c r="XFD1"><v>1</v></c></row></sheetData>';
    const loosely = '<sheetData><row r="1"><c r="$XFD$1"><v>1</v></c></row></sheetData>';
    const byColumn = '<cols><col min="16384" max="16384" width="9"/></cols><sheetData/>';
    const byMerge = '<sheetData/><mergeCells count="1"><mergeCell ref="XFC1:XFD1"/></mergeCells>';
    const sheets = (body: string, count: number) => Array.from({ length: count }, () => body);

    for (const body of [lastColumn, loosely, byColumn, byMerge]) {
      await expect(
        SpreadsheetFile.importXlsx(await xlsxWithSheets(sheets(body, 129))),
      ).rejects.toMatchObject({
        code: "limit-exceeded",
        message: expect.stringContaining("total column limit"),
      });
    }

    const imported = await SpreadsheetFile.importXlsx(await xlsxWithSheets(sheets(lastColumn, 3)));
    expect(imported.worksheets.items.map((sheet) => sheet.getRange("XFD1").values)).toEqual([
      [[1]],
      [[1]],
      [[1]],
    ]);
  }, 30_000);

  // The shape Excel writes after formatting whole columns or a whole sheet.
  test("imports several sheets whose formatting covers every column", async () => {
    const body =
      '<cols><col min="1" max="1" width="30" customWidth="1"/>' +
      '<col min="2" max="16384" width="12" style="0" customWidth="1"/></cols><sheetData>' +
      '<row r="1" spans="1:2"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row></sheetData>';
    const imported = await SpreadsheetFile.importXlsx(
      await xlsxWithSheets(Array.from({ length: 12 }, () => body)),
    );
    expect(imported.worksheets.items).toHaveLength(12);
    for (const sheet of imported.worksheets.items) {
      expect(sheet.getRange("A1:B1").values).toEqual([[1, 2]]);
    }
  }, 30_000);

  test("imports a sheet that uses only its last row and column", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsxWithSheets([
        '<cols><col min="1" max="16384" width="20" customWidth="1"/></cols><sheetData>' +
          '<row r="2" ht="30" customHeight="1"/>' +
          '<row r="1048575"><c r="B1048575"><v>4</v></c><c><v>5</v></c></row>' +
          '<row r="1048576" ht="45" customHeight="1"><c r="A1048576"><v>7</v></c>' +
          '<c r="XFD1048576"><f>A1048576*2</f><v>14</v></c></row></sheetData>' +
          '<mergeCells count="1"><mergeCell ref="C1048575:D1048576"/></mergeCells>',
      ]),
    );
    const sheet = imported.worksheets.getItem("Sheet1");
    expect(sheet.getRange("A1048576").values).toEqual([[7]]);
    expect(sheet.getRange("B1048575:C1048575").values).toEqual([[4, 5]]);
    expect(sheet.getRange("XFD1048576").formulas).toEqual([["=A1048576*2"]]);
    expect([...sheet.cellEntries()]).toHaveLength(4);
  }, 30_000);

  test("reads only the rows and cells a sheet has", () => {
    const source = new ExcelJS.Workbook();
    const sourceSheet = source.addWorksheet("Sparse");
    sourceSheet.getCell("XFD1048576").value = 3;
    sourceSheet.mergeCells("B2:C2");
    const walked = () => {
      throw new Error("unexpected full iteration");
    };
    sourceSheet.eachRow = walked;
    sourceSheet.getRow(1_048_576).eachCell = walked;
    Object.defineProperty(sourceSheet, "model", { get: walked });

    const sheet = importWorkbook(source).worksheets.getItem("Sparse");
    expect(sheet.getRange("XFD1048576").values).toEqual([[3]]);
    expect(() => sheet.mergeCells("C2:D2")).toThrow(/overlaps an existing merge/i);
  });

  test("imports every sheet when sheet ids repeat", async () => {
    const body = (value: number) =>
      `<sheetData><row r="1"><c r="A1"><v>${value}</v></c></row></sheetData>`;
    for (const ids of [
      ["1", "1", "1"],
      ["7", "3", "7"],
    ]) {
      const source = await rewriteXlsx(
        await xlsxWithSheets([body(1), body(2), body(3)]),
        "xl/workbook.xml",
        (xml) => {
          let index = 0;
          return xml.replace(/sheetId="\d+"/g, () => `sheetId="${ids[index++]}"`);
        },
      );
      const imported = await SpreadsheetFile.importXlsx(source);
      expect(
        imported.worksheets.items.map((sheet) => [sheet.name, sheet.getRange("A1").values]),
      ).toEqual([
        ["Sheet1", [[1]]],
        ["Sheet2", [[2]]],
        ["Sheet3", [[3]]],
      ]);
    }
  });

  test("accepts names for whole rows, columns and large ranges, but no other formula", async () => {
    const withName = async (name: string, value: string): Promise<Uint8Array> => {
      const source = new ExcelJS.Workbook();
      source.addWorksheet("It's a list").getCell("A1").value = 1;
      const names = `<definedNames><definedName name="${name}">${value}</definedName></definedNames>`;
      return editXlsx(new Uint8Array(await source.xlsx.writeBuffer()), {
        "xl/workbook.xml": (xml) => xml.replace("</sheets>", `</sheets>${names}`),
      });
    };
    for (const [name, value] of [
      ["_xlnm.Print_Titles", "'It''s a list'!$1:$1"],
      ["_xlnm.Print_Titles", "'It''s a list'!$A:$B,'It''s a list'!$1:$2"],
      ["_xlnm._FilterDatabase", "'It''s a list'!$A$1:$H$90000"],
    ] as const) {
      const imported = await SpreadsheetFile.importXlsx(await withName(name, value));
      expect(imported.worksheets.items[0]!.getRange("A1").values).toEqual([[1]]);
    }
    for (const value of [
      "'[1]Sheet1'!$1:$1",
      "[1]Sheet1!$A:$A",
      "'app|topic'!$1:$1",
      "'It''s a list'!$1:$1,WEBSERVICE(&quot;x&quot;)",
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(await withName("_xlnm.Print_Titles", value)),
      ).rejects.toMatchObject({ code: "active-content" });
    }
  });

  test("does not expand the ranges that names cover", async () => {
    const source = new ExcelJS.Workbook();
    source.addWorksheet("S").getCell("A1").value = 1;
    source.definedNames.add("S!$A$1:$B$3", "Block");

    const bytes = new Uint8Array(await source.xlsx.writeBuffer());
    const { relationships } = await preflightXlsx(bytes, DEFAULT_XLSX_IMPORT_LIMITS);
    const loaded = await loadExcelWorkbook(bytes, relationships);
    expect(loaded.definedNames.model).toEqual([]);
    expect(loaded.getWorksheet("S")?.getCell("A1").value).toBe(1);
  });

  test("refuses merged ranges that overlap and keeps the others as they are", async () => {
    const merges = (...references: string[]) =>
      '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="C1"><v>3</v></c></row></sheetData>' +
      `<mergeCells>${references.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
    for (const references of [
      ["A1:B2", "B2:C3"],
      ["A1:B2", "A1:B2"],
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(await xlsxWithSheets([merges(...references)])),
      ).rejects.toMatchObject({
        name: "SpreadsheetSecurityError",
        code: "invalid-package",
        message: expect.stringContaining("merged ranges"),
      });
    }

    const imported = await SpreadsheetFile.importXlsx(
      await xlsxWithSheets([merges("C1:D1", "A1:B2", "A3:D3")]),
    );
    const sheet = imported.worksheets.getItem("Sheet1");
    expect(sheet.getRange("A1:D1").values).toEqual([[1, null, 3, null]]);
    expect([...sheet.mergeRegions()]).toEqual([
      { row: 0, col: 2, rowCount: 1, colCount: 2 },
      { row: 0, col: 0, rowCount: 2, colCount: 2 },
      { row: 2, col: 0, rowCount: 1, colCount: 4 },
    ]);
    expect(() => sheet.mergeCells("B2:B3")).toThrow(/overlaps an existing merge/i);
  });

  test("refuses a picture outside the worksheet and keeps one at its edge", async () => {
    const source = new ExcelJS.Workbook();
    const imageId = source.addImage({ base64: ONE_PIXEL_PNG, extension: "png" });
    source
      .addWorksheet("S")
      .addImage(imageId, { tl: { col: 5, row: 1 }, ext: { width: 4, height: 4 } });
    const bytes = new Uint8Array(await source.xlsx.writeBuffer());
    const at = (column: number, row: number) =>
      rewriteXlsx(bytes, "xl/drawings/drawing1.xml", (xml) =>
        xml
          .replace("<xdr:col>5</xdr:col>", `<xdr:col>${column}</xdr:col>`)
          .replace("<xdr:row>1</xdr:row>", `<xdr:row>${row}</xdr:row>`),
      );

    for (const [column, row] of [
      [16_384, 0],
      [0, 1_048_576],
    ] as const) {
      await expect(SpreadsheetFile.importXlsx(await at(column, row))).rejects.toMatchObject({
        name: "SpreadsheetSecurityError",
        code: "invalid-package",
        message: expect.stringContaining("outside the worksheet"),
      });
    }
    const imported = await SpreadsheetFile.importXlsx(await at(16_383, 1_048_575));
    expect(imported.worksheets.getItem("S").images.items[0]?.config.anchor).toMatchObject({
      from: { row: 1_048_575, col: 16_383 },
    });
  });

  test("counts a shared drawing's pictures once for each sheet that shows it", async () => {
    const source = new ExcelJS.Workbook();
    const imageId = source.addImage({ base64: ONE_PIXEL_PNG, extension: "png" });
    const first = source.addWorksheet("S1");
    for (let row = 0; row < 101; row += 1) {
      first.addImage(imageId, { tl: { col: 0, row }, ext: { width: 4, height: 4 } });
    }
    for (let sheet = 2; sheet <= 100; sheet += 1) source.addWorksheet(`S${sheet}`);
    const { default: JSZip } = await import("jszip");
    const sharing = async (sheets: number) => {
      const zip = await JSZip.loadAsync(await source.xlsx.writeBuffer());
      const relationships = await zip.file("xl/worksheets/_rels/sheet1.xml.rels")!.async("text");
      const drawing = /<drawing [^>]*>/.exec(
        await zip.file("xl/worksheets/sheet1.xml")!.async("text"),
      )![0];
      for (let sheet = 2; sheet <= sheets; sheet += 1) {
        const part = `xl/worksheets/sheet${sheet}.xml`;
        const xml = await zip.file(part)!.async("text");
        zip.file(part, xml.replace("</worksheet>", `${drawing}</worksheet>`));
        zip.file(`xl/worksheets/_rels/sheet${sheet}.xml.rels`, relationships);
      }
      return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    };

    await expect(SpreadsheetFile.importXlsx(await sharing(100))).rejects.toMatchObject({
      code: "limit-exceeded",
      message: expect.stringContaining("total picture limit"),
    });
    const imported = await SpreadsheetFile.importXlsx(await sharing(3));
    expect(imported.worksheets.items.slice(0, 4).map((sheet) => sheet.images.items.length)).toEqual(
      [101, 101, 101, 0],
    );
  }, 30_000);

  test("limits the length of style text", async () => {
    const withFont = async (length: number) =>
      rewriteXlsx(await plainXlsx(), "xl/styles.xml", (xml) => {
        const changed = xml.replace(/<name val="[^"]*"/, `<name val="${"F".repeat(length)}"`);
        expect(changed).not.toBe(xml);
        return changed;
      });
    await expect(SpreadsheetFile.importXlsx(await withFont(256))).rejects.toMatchObject({
      code: "limit-exceeded",
      entryName: "xl/styles.xml",
    });
    const imported = await SpreadsheetFile.importXlsx(await withFont(255));
    expect(imported.worksheets.getItem("Sheet1").getRange("A1").values).toEqual([["safe"]]);
  });

  test("imports an ordinary whole-column data validation", async () => {
    const { default: JSZip } = await import("jszip");
    const zip = await JSZip.loadAsync(await plainXlsx());
    const sheetEntry = Object.keys(zip.files).find((name) =>
      /^xl\/worksheets\/[^/]+\.xml$/i.test(name),
    );
    if (!sheetEntry) throw new Error("expected a worksheet part");
    const sheetXml = await zip.file(sheetEntry)!.async("string");
    const validations =
      '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="A1:A1048576">' +
      '<formula1>"safe,unsafe"</formula1></dataValidation></dataValidations>';
    const anchor = sheetXml.includes("<pageMargins") ? "<pageMargins" : "</worksheet>";
    expect(sheetXml).toContain("</sheetData>");
    expect(sheetXml).not.toContain("<dataValidations");
    zip.file(sheetEntry, sheetXml.replace(anchor, validations + anchor));
    const withColumnValidation = await zip.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
    });

    const imported = await SpreadsheetFile.importXlsx(withColumnValidation);
    const sheet = imported.worksheets.getItem("Sheet1");
    expect(sheet.getRange("A1").values).toEqual([["safe"]]);
    expect(sheet.dataValidations.get(sheet.getRange("A1").address)?.rule.type).toBe("list");
  }, 30_000);

  test("enforces aggregate formula, XML, style, and decoded-media budgets", async () => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Aggregates");
    sheet.getRange("A1:B2").values = [
      [1, null],
      [2, null],
    ];
    sheet.getRange("B1").formulas = [["=A1*2"]];
    sheet.getRange("B1:B2").fillDown();
    for (const row of [3, 4]) {
      sheet.images.add({
        dataUrl: ONE_PIXEL_PNG,
        contentType: "image/png",
        anchor: { from: { row, col: 0 }, extent: { widthPx: 1, heightPx: 1 } },
      });
    }
    const bytes = new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());

    for (const limits of [
      { formulas: 1 },
      { formulaBytes: 4 },
      { xmlTextCharacters: 1 },
      { styleRecords: 1 },
      { mediaEntries: 1 },
      { mediaBytes: 100 },
      { imagePixels: 1 },
    ]) {
      await expect(SpreadsheetFile.importXlsx(bytes, { limits })).rejects.toMatchObject({
        code: "limit-exceeded",
      });
    }
  });

  test("validates option bags without invoking accessors", async () => {
    const bytes = await plainXlsx();
    let reads = 0;
    const hostile = {} as Record<string, unknown>;
    Object.defineProperty(hostile, "limits", {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    await expect(SpreadsheetFile.importXlsx(bytes, hostile as never)).rejects.toThrow(
      /data properties/i,
    );
    expect(reads).toBe(0);
    await expect(
      SpreadsheetFile.importXlsx(bytes, { limits: { unknown: 1 } as never }),
    ).rejects.toThrow(/unknown property/i);
  });
});

const ONE_PIXEL_JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCOiiigD//Z";
const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/** A sheet with a table and a picture, in the layout Excel writes. */
async function linkedXlsx(): Promise<{ bytes: Uint8Array; relationships: string }> {
  const source = new ExcelJS.Workbook();
  const sheet = source.addWorksheet("S");
  sheet.addTable({
    name: "T1",
    ref: "A1",
    headerRow: true,
    columns: [{ name: "Item" }, { name: "Cost" }],
    rows: [["Pen", 3]],
  });
  const imageId = source.addImage({ base64: ONE_PIXEL_PNG, extension: "png" });
  sheet.addImage(imageId, { tl: { col: 5, row: 1 }, ext: { width: 4, height: 4 } });
  return {
    bytes: new Uint8Array(await source.xlsx.writeBuffer()),
    relationships: "xl/worksheets/_rels/sheet1.xml.rels",
  };
}

async function editXlsx(
  bytes: Uint8Array,
  edits: Record<string, (xml: string) => string>,
  renames: Record<string, string> = {},
  added: Record<string, Uint8Array> = {},
): Promise<Uint8Array> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  for (const [name, edit] of Object.entries(edits)) {
    zip.file(name, edit(await zip.file(name)!.async("string")));
  }
  for (const [from, to] of Object.entries(renames)) {
    const part = zip.file(from);
    if (!part) continue;
    zip.file(to, await part.async("uint8array"));
    zip.remove(from);
  }
  for (const [name, content] of Object.entries(added)) zip.file(name, content);
  return await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

async function plainXlsx(): Promise<Uint8Array> {
  const workbook = Workbook.create();
  workbook.worksheets.add("Sheet1").getRange("A1").values = [["safe"]];
  return new Uint8Array(await (await SpreadsheetFile.exportXlsx(workbook)).arrayBuffer());
}

/** A workbook whose sheets, named Sheet1 onwards, hold the given parts of the worksheet XML. */
async function xlsxWithSheets(bodies: readonly string[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  for (const index of bodies.keys()) workbook.addWorksheet(`Sheet${index + 1}`);
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  for (const [index, body] of bodies.entries()) {
    zip.file(
      `xl/worksheets/sheet${index + 1}.xml`,
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</worksheet>`,
    );
  }
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

async function rewriteXlsx(
  source: Uint8Array,
  part: string,
  rewrite: (xml: string) => string,
): Promise<Uint8Array> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(source);
  zip.file(part, rewrite(await zip.file(part)!.async("text")));
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

function zipTimestamps(source: Uint8Array): Array<{ time: number; date: number }> {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const values = new Map<string, { time: number; date: number }>();
  for (const entry of centralEntries(source)) {
    const time = view.getUint16(entry.centralOffset + 12, true);
    const date = view.getUint16(entry.centralOffset + 14, true);
    const localTime = view.getUint16(entry.localOffset + 10, true);
    const localDate = view.getUint16(entry.localOffset + 12, true);
    expect({ localTime, localDate }).toEqual({
      localTime: time,
      localDate: date,
    });
    values.set(`${time}:${date}`, { time, date });
  }
  return [...values.values()];
}

function appendStoredZipEntry(source: Uint8Array, name: string, payload: Uint8Array): Uint8Array {
  const endOffset = findEndOfCentralDirectory(source);
  const sourceView = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const count = sourceView.getUint16(endOffset + 10, true);
  const centralSize = sourceView.getUint32(endOffset + 12, true);
  const centralOffset = sourceView.getUint32(endOffset + 16, true);
  const nameBytes = new TextEncoder().encode(name);
  const checksum = crc32(payload);

  const local = new Uint8Array(30 + nameBytes.length + payload.length);
  const localView = new DataView(local.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(4, 20, true);
  localView.setUint32(14, checksum, true);
  localView.setUint32(18, payload.length, true);
  localView.setUint32(22, payload.length, true);
  localView.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(payload, 30 + nameBytes.length);

  const central = new Uint8Array(46 + nameBytes.length);
  const centralView = new DataView(central.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(4, 20, true);
  centralView.setUint16(6, 20, true);
  centralView.setUint32(16, checksum, true);
  centralView.setUint32(20, payload.length, true);
  centralView.setUint32(24, payload.length, true);
  centralView.setUint16(28, nameBytes.length, true);
  centralView.setUint32(42, centralOffset, true);
  central.set(nameBytes, 46);

  const nextCentralOffset = centralOffset + local.length;
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, count + 1, true);
  endView.setUint16(10, count + 1, true);
  endView.setUint32(12, centralSize + central.length, true);
  endView.setUint32(16, nextCentralOffset, true);

  return concat(
    source.subarray(0, centralOffset),
    local,
    source.subarray(centralOffset, endOffset),
    central,
    end,
  );
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset;
  }
  throw new Error("ZIP end record not found");
}

function markFirstEntryEncrypted(source: Uint8Array): Uint8Array {
  const bytes = source.slice();
  const view = new DataView(bytes.buffer);
  const end = findEndOfCentralDirectory(bytes);
  const centralOffset = view.getUint32(end + 16, true);
  if (view.getUint32(centralOffset, true) !== 0x02014b50)
    throw new Error("ZIP central entry not found");
  const localOffset = view.getUint32(centralOffset + 42, true);
  view.setUint16(centralOffset + 8, view.getUint16(centralOffset + 8, true) | 1, true);
  view.setUint16(localOffset + 6, view.getUint16(localOffset + 6, true) | 1, true);
  return bytes;
}

type CentralEntry = {
  name: string;
  centralOffset: number;
  localOffset: number;
};

function centralEntries(bytes: Uint8Array): CentralEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndOfCentralDirectory(bytes);
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const entries: CentralEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("Invalid central entry");
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
      centralOffset: offset,
      localOffset: view.getUint32(offset + 42, true),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function localDataStart(bytes: Uint8Array, localOffset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (
    localOffset +
    30 +
    view.getUint16(localOffset + 26, true) +
    view.getUint16(localOffset + 28, true)
  );
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function crc32(bytes: Uint8Array): number {
  let checksum = 0xffffffff;
  for (const byte of bytes) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
    }
  }
  return (checksum ^ 0xffffffff) >>> 0;
}
