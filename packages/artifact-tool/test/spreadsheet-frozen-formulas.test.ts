import { describe, expect, spyOn, test } from "bun:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";

import { formulaValuesOnImport, leftOutOnImport } from "../src/office-left-out";
import type { Workbook } from "../src/spreadsheet";
import { SpreadsheetFile } from "../src/spreadsheet-file";
import { isActiveFormula, validateSupportedFormula } from "../src/spreadsheet-formula";

const NONE = { cells: [], more: 0 };

async function xlsx(
  sheetData: string,
  { sheetName = "S", extra = "", parts = {} as Record<string, string>, names = "" } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Placeholder").getCell("A1").numFmt = "yyyy-mm-dd";
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData>${extra}</worksheet>`,
  );
  const book = await zip.file("xl/workbook.xml")!.async("text");
  zip.file(
    "xl/workbook.xml",
    book
      .replace('name="Placeholder"', `name="${sheetName}"`)
      .replace("</sheets>", `</sheets>${names}`),
  );
  for (const [name, xml] of Object.entries(parts)) zip.file(name, xml);
  return zip.generateAsync({ type: "uint8array" }) as Promise<Uint8Array<ArrayBuffer>>;
}

const row = (index: number, cells: string): string => `<row r="${index}">${cells}</row>`;
const cellsOf = (workbook: Workbook) => workbook.worksheets.items[0]!;

describe("formulas an editable workbook cannot hold", () => {
  test("keep the value the file saved, and are listed", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        [
          row(1, '<c r="A1"><v>2</v></c><c r="B1"><f>A1*2</f><v>4</v></c>'),
          row(
            2,
            '<c r="A2"><f>VLOOKUP(1,A1:B1,2)</f><v>7</v></c><c r="B2"><f>A2+1</f><v>8</v></c>',
          ),
          row(3, '<c r="A3"><f>SUMIF(A1:A1,"&gt;1")</f><v>0</v></c>'),
          row(4, '<c r="A4" t="b"><f>ISBLANK(A1)</f><v>0</v></c>'),
          row(5, '<c r="A5" t="e"><f>VLOOKUP(9,A1:B1,2,FALSE)</f><v>#N/A</v></c>'),
          row(6, '<c r="A6" t="str"><f>TEXT(A1,"0")</f><v>2</v></c>'),
          row(7, '<c r="A7" t="str"><f>TEXT(A9,"")</f><v></v></c>'),
          row(8, '<c r="A8"><f>Table1[Amount]</f></c>'),
          row(9, '<c r="C9"><f>SUBTOTAL(9,A1:A2)</f></c>'),
        ].join(""),
      ),
    );
    const sheet = cellsOf(imported);
    expect(sheet.getRange("A1:B8").values).toEqual([
      [2, 4],
      [7, 8],
      [0, null],
      [false, null],
      ["#N/A", null],
      ["2", null],
      ["", null],
      [null, null],
    ]);
    expect(sheet.getRange("A1:B3").formulas).toEqual([
      [null, "=A1*2"],
      [null, "=A2+1"],
      [null, null],
    ]);
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: { cells: ["S!A2:A7"], more: 0 },
      empty: { cells: ["S!A8", "S!C9"], more: 0 },
    });
    expect(leftOutOnImport(imported)).toEqual(["formulas"]);

    // The kept value is an ordinary constant: formulas that use it follow an edit to it.
    sheet.getRange("A1").values = [[50]];
    expect(sheet.getRange("A2:B2").values).toEqual([[7, 8]]);
    sheet.getRange("A2").values = [[10]];
    expect(sheet.getRange("B1:B2").values).toEqual([[100], [11]]);
  });

  test("name nothing when every formula is supported", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(row(1, '<c r="A1"><v>2</v></c><c r="B1"><f>SUM(A1:A1)</f><v>2</v></c>')),
    );
    expect(cellsOf(imported).getRange("B1").formulas).toEqual([["=SUM(A1:A1)"]]);
    expect(formulaValuesOnImport(imported)).toBeUndefined();
    expect(leftOutOnImport(imported)).toEqual([]);
  });

  test("read dates, and text in cells formatted as dates", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        row(1, '<c r="A1" s="1"><f>EDATE(B1,1)</f><v>45658</v></c>') +
          row(2, '<c r="A2" s="1" t="str"><f>TEXT(B1,"x")</f><v>soon</v></c>') +
          row(3, '<c r="A3" s="1" t="e"><f>EDATE("x",1)</f><v>#VALUE!</v></c>') +
          row(4, '<c r="A4" s="1" t="b"><f>ISTEXT(A1)</f><v>1</v></c>'),
      ),
    );
    expect(cellsOf(imported).getRange("A1:A4").values).toEqual([
      [new Date("2025-01-01T00:00:00.000Z")],
      ["soon"],
      ["#VALUE!"],
      [true],
    ]);
  });

  test("cover filled-down formulas, arrays and data tables", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        [
          row(
            1,
            '<c r="A1"><f t="shared" ref="A1:A3" si="0">B1*2</f><v>0</v></c><c r="C1"><f t="shared" ref="C1:C3" si="1">SUMIF(B1:B1,1)</f><v>1</v></c>',
          ),
          row(
            2,
            '<c r="A2"><f t="shared" si="0"/><v>0</v></c><c r="C2"><f t="shared" si="1"/><v>2</v></c>',
          ),
          row(
            3,
            '<c r="A3"><f t="shared" si="0"/><v>6</v></c><c r="C3"><f t="shared" si="1"/><v>3</v></c>',
          ),
          row(4, '<c r="D4"><f t="array" ref="D4:D5">TRANSPOSE(A1:B1)</f><v>5</v></c>'),
          row(
            5,
            '<c r="D5"><v>6</v></c><c r="E5"><f t="dataTable" ref="E5:E5" r1="A1"/><v>9</v></c><c r="F5"><f t="dataTable" ref="F5:G6" dt2D="1" r1="A1" r2="A2"/><v>1</v></c><c r="G5"><v>2</v></c>',
          ),
          row(6, '<c r="F6"><v>3</v></c><c r="G6"><v>4</v></c>'),
        ].join(""),
      ),
    );
    const sheet = cellsOf(imported);
    expect(sheet.getRange("A1").formulas).toEqual([["=B1*2"]]);
    expect(sheet.getRange("A2:A3").values).toEqual([[0], [6]]);
    expect(sheet.getRange("C1:C3").values).toEqual([[1], [2], [3]]);
    expect(sheet.getRange("D4:E5").values).toEqual([
      [5, null],
      [6, 9],
    ]);
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: { cells: ["S!C1:C3", "S!A2:A3", "S!D4:D5", "S!E5", "S!F5:G6"], more: 0 },
      empty: NONE,
    });
  });

  test("count every cell of an array past the listed ones", async () => {
    const rows = Array.from({ length: 31 }, (_, index) => {
      const at = index * 2 + 1;
      return row(
        at,
        `<c r="A${at}"><f t="array" ref="A${at}:B${at}">TRANSPOSE(D1:D2)</f><v>1</v></c><c r="B${at}"><v>2</v></c>`,
      );
    }).join("");
    const imported = await SpreadsheetFile.importXlsx(await xlsx(rows));
    const { saved } = formulaValuesOnImport(imported)!;
    expect(saved.cells).toHaveLength(30);
    expect(saved.more).toBe(2);
  });

  test("read a rich text and a date saved in ISO form", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("S");
    sheet.getCell("A1").value = { richText: [{ text: "two " }, { text: "parts" }] };
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer({ useSharedStrings: true }));
    const path = "xl/worksheets/sheet1.xml";
    const xml = await zip.file(path)!.async("text");
    zip.file(
      path,
      xml.replace(
        /<sheetData>.*<\/sheetData>/su,
        `<sheetData>${row(1, '<c r="A1" t="s"><f>T(B1)</f><v>0</v></c><c r="B1" t="s"><f>T(B1)</f><v>0</v></c>')}${row(2, '<c r="A2" t="d"><f>TODAY()</f><v>2025-03-04T00:00:00</v></c><c r="B2" t="d"><f>TODAY()</f><v>2025-03-04</v></c>')}</sheetData>`,
      ),
    );
    const source = (await zip.generateAsync({ type: "uint8array" })) as Uint8Array<ArrayBuffer>;
    const date = new Date("2025-03-04T00:00:00.000Z");
    expect(cellsOf(await SpreadsheetFile.importXlsx(source)).getRange("A1:B2").values).toEqual([
      ["two parts", "two parts"],
      [date, date],
    ]);
  });

  test("keep a saved date as text when it is not one, however long it is", async () => {
    const text = `${"T".repeat(30_000)}-`;
    const cell = (value: string) => `<c r="A1" t="d"><f>TODAY()</f><v>${value}</v></c>`;
    const imported = await SpreadsheetFile.importXlsx(await xlsx(row(1, cell(text))));
    expect(cellsOf(imported).getRange("A1").values).toEqual([[text]]);
    expect(formulaValuesOnImport(imported)?.saved.cells).toEqual(["S!A1"]);

    const started = performance.now();
    await SpreadsheetFile.importXlsx(await xlsx(row(1, cell("T".repeat(900_000))))).catch(
      () => undefined,
    );
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 20_000);

  test("join a rich text once, however many cells saved it", async () => {
    const parts = 2_000;
    const cells = 2_000;
    const text = `<si>${"<r><t>ab</t></r>".repeat(parts)}</si>`;
    const base = await JSZip.loadAsync(await xlsx(""));
    const types = await base.file("[Content_Types].xml")!.async("text");
    const relationships = await base.file("xl/_rels/workbook.xml.rels")!.async("text");
    const source = await xlsx(
      Array.from({ length: cells }, (_, index) =>
        row(index + 1, `<c r="A${index + 1}" t="s"><f>T(B1)</f><v>0</v></c>`),
      ).join(""),
      {
        parts: {
          "xl/sharedStrings.xml": `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${text}</sst>`,
          ...(types.includes("sharedStrings")
            ? {}
            : {
                "[Content_Types].xml": types.replace(
                  "</Types>",
                  '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
                ),
                "xl/_rels/workbook.xml.rels": relationships.replace(
                  "</Relationships>",
                  '<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
                ),
              }),
        },
      },
    );
    const join = spyOn(Array.prototype, "join");
    let joins: number;
    try {
      await SpreadsheetFile.importXlsx(source);
      joins = join.mock.contexts.filter(
        (items) => Array.isArray(items) && items.length === parts,
      ).length;
    } finally {
      join.mockRestore();
    }
    expect(joins).toBeLessThan(10);
  });

  test("list a fixed number of cells, with sheet names a formula would accept", async () => {
    const cells = Array.from({ length: 40 }, (_, index) =>
      row(index * 2 + 1, `<c r="A${index * 2 + 1}"><f>RAND()</f><v>${index}</v></c>`),
    ).join("");
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(cells, { sheetName: "It's 2026" }),
    );
    const { saved, empty } = formulaValuesOnImport(imported)!;
    expect(saved.cells).toHaveLength(30);
    expect(saved.cells[0]).toBe("'It''s 2026'!A1");
    expect(saved.more).toBe(10);
    expect(empty).toEqual(NONE);
  });

  test("are written as values, and the untouched file keeps its formulas", async () => {
    const source = await xlsx(
      row(1, '<c r="A1"><f>RAND()</f><v>3</v></c><c r="B1"><f>A1+1</f><v>4</v></c>'),
    );
    const imported = await SpreadsheetFile.importXlsx(source);
    expect(await (await SpreadsheetFile.exportXlsx(imported)).bytes()).toEqual(source);

    cellsOf(imported).getRange("C1").values = [["edited"]];
    await expect(SpreadsheetFile.exportXlsx(imported)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
    });
    const exported = await SpreadsheetFile.exportXlsx(imported, { unsupportedContent: "discard" });
    const reopened = await SpreadsheetFile.importXlsx(exported);
    expect(cellsOf(reopened).getRange("A1:C1").values).toEqual([[3, 4, "edited"]]);
    expect(cellsOf(reopened).getRange("A1:B1").formulas).toEqual([[null, "=A1+1"]]);
    expect(formulaValuesOnImport(reopened)).toBeUndefined();
  });

  test("are still refused where asked, in rules, and when they reach outside the file", async () => {
    const unsupported = row(1, '<c r="A1"><f>RAND()</f><v>3</v></c>');
    await expect(
      SpreadsheetFile.importXlsx(await xlsx(unsupported), { unsupportedContent: "error" }),
    ).rejects.toMatchObject({ name: "SpreadsheetFidelityError" });
    const rules = [
      '<conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>ISODD(A1)</formula></cfRule></conditionalFormatting>',
      '<dataValidations count="1"><dataValidation type="custom" sqref="A1"><formula1>ISODD(A1)</formula1></dataValidation></dataValidations>',
    ];
    for (const extra of rules) {
      await expect(
        SpreadsheetFile.importXlsx(await xlsx(row(1, '<c r="A1"><v>3</v></c>'), { extra })),
      ).rejects.toMatchObject({ code: "active-content" });
    }
    for (const formula of [
      'WEBSERVICE("x")',
      "IF(A2,cmd|' /c calc'!A1,1)",
      "[1]Sheet1!A1",
      "'C:\\Files\\[Book.xlsx]Sheet1'!A1",
      "WEB<!-- -->SERVICE(A2)",
      "WEB</f><f>SERVICE(A2)",
      'SUM(<![CDATA["]]>[1]Sheet1!A1<![CDATA["]]>)',
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(await xlsx(row(1, `<c r="A1"><f>${formula}</f><v>1</v></c>`))),
      ).rejects.toMatchObject({ name: "SpreadsheetSecurityError" });
    }
  });

  test("in names do not stop the import", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(row(1, '<c r="A1"><f>SUM(Moving)</f><v>3</v></c>'), {
        names:
          '<definedNames><definedName name="Moving">OFFSET(S!$A$2,0,0,COUNTA(S!$A:$A),1)</definedName></definedNames>',
      }),
    );
    expect(cellsOf(imported).getRange("A1").values).toEqual([[3]]);
    expect(leftOutOnImport(imported)).toEqual(["named_ranges", "formulas"]);
  });
});

describe("dates a cell holds in ISO form", () => {
  const date = (reference: string, text: string, style = ' s="1"') =>
    `<c r="${reference}"${style} t="d"><v>${text}</v></c>`;
  const utc = (text: string) => new Date(`${text}Z`);

  test("are the date and time the file says, and stay so when exported", async () => {
    const cells: Array<[string, Date]> = [
      ["2025-03-04", utc("2025-03-04T00:00:00")],
      ["2025-03-04T13:45", utc("2025-03-04T13:45:00")],
      ["2025-03-04T13:45:30", utc("2025-03-04T13:45:30")],
      ["2025-03-04 13:45:30", utc("2025-03-04T13:45:30")],
      ["2025-03-04T13:45:30.250", utc("2025-03-04T13:45:30.250")],
      ["2025-07-04T23:59:59Z", utc("2025-07-04T23:59:59")],
      ["1900-03-01", utc("1900-03-01T00:00:00")],
      ["2024-02-29", utc("2024-02-29T00:00:00")],
      ["9999-12-31", utc("9999-12-31T00:00:00")],
      ["13:45:30", utc("1899-12-30T13:45:30")],
    ];
    const expected = cells.map(([, value]) => [value]);
    const book = await xlsx(
      cells.map(([text], index) => row(index + 1, date(`A${index + 1}`, text))).join(""),
    );
    for (const epoch of [false, true]) {
      const zip = await JSZip.loadAsync(book);
      const main = await zip.file("xl/workbook.xml")!.async("text");
      expect(main).toMatch(/<workbookPr[^>]*\/>/u);
      zip.file(
        "xl/workbook.xml",
        main.replace(/<workbookPr[^>]*\/>/u, `<workbookPr${epoch ? ' date1904="1"' : ""}/>`),
      );
      const source = (await zip.generateAsync({ type: "uint8array" })) as Uint8Array<ArrayBuffer>;
      const imported = await SpreadsheetFile.importXlsx(source);
      const range = `A1:A${cells.length}`;
      expect(cellsOf(imported).getRange(range).values).toEqual(expected);
      expect(formulaValuesOnImport(imported)).toBeUndefined();

      cellsOf(imported).getRange("C1").values = [["edited"]];
      const exported = await SpreadsheetFile.exportXlsx(imported, {
        unsupportedContent: "discard",
      });
      const reopened = await SpreadsheetFile.importXlsx(exported);
      expect(cellsOf(reopened).getRange(range).values).toEqual(expected);
    }
  });

  test("stay dates in cells without a date format", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        row(
          1,
          date("A1", "2025-03-04", "") +
            date("B1", "2025-03-04T13:45:30", "") +
            date("C1", "13:45:30", ""),
        ),
      ),
    );
    const formats = [0, 1, 2].map(
      (column) => cellsOf(imported).cellData(0, column).format.numberFormat,
    );
    expect(formats).toEqual(["yyyy-mm-dd", "yyyy-mm-dd hh:mm:ss", "hh:mm:ss"]);
    const reopened = await SpreadsheetFile.importXlsx(await SpreadsheetFile.exportXlsx(imported));
    expect(cellsOf(reopened).getRange("A1:C1").values).toEqual([
      [utc("2025-03-04T00:00:00"), utc("2025-03-04T13:45:30"), utc("1899-12-30T13:45:30")],
    ]);
  });

  test("are read without a cell reference, and with a comment inside", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        '<row r="1"><c r="A1"><v>1</v></c><c s="1" t="d"><v>2025-<!-- 1 -->03-04</v></c></row>' +
          '<row r="5"><c r="C5" s="1" t="d"><v>2025-03-05</v></c></row>',
      ),
    );
    expect(cellsOf(imported).getRange("A1:B1").values).toEqual([[1, utc("2025-03-04T00:00:00")]]);
    expect(cellsOf(imported).getRange("C5").values).toEqual([[utc("2025-03-05T00:00:00")]]);
  });

  test("are kept as text and listed when they are not clear", async () => {
    const unclear = [
      "2025-02-30",
      "2025-13-01",
      "2025-03-04T24:00:00",
      "2025-03-04T12:00:00+02:00",
      "2025-03",
      "2025",
      "1900-02-29",
      "1900-01-15",
      "P1D",
      "03/04/2025",
      "soon",
    ];
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        unclear.map((text, index) => row(index + 1, date(`A${index + 1}`, text, ""))).join(""),
      ),
    );
    const values = unclear.map((text) => [text]);
    expect(cellsOf(imported).getRange(`A1:A${unclear.length}`).values).toEqual(values);
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: NONE,
      empty: NONE,
      dates: { cells: [`S!A1:A${unclear.length}`], more: 0 },
    });
    expect(leftOutOnImport(imported)).toEqual([]);
    const reopened = await SpreadsheetFile.importXlsx(await SpreadsheetFile.exportXlsx(imported));
    expect(cellsOf(reopened).getRange(`A1:A${unclear.length}`).values).toEqual(values);
  });

  test("do not change a formula the workbook calculates", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        row(1, `${date("A1", "2025-03-04")}<c r="B1" t="d"><f>1+1</f><v>2025-03-04</v></c>`),
      ),
    );
    expect(cellsOf(imported).getRange("B1").formulas).toEqual([["=1+1"]]);
    expect(cellsOf(imported).getRange("B1").values).toEqual([[2]]);
    expect(formulaValuesOnImport(imported)).toBeUndefined();
  });
});

describe("dynamic arrays", () => {
  /** A workbook with the part Excel adds when a sheet has dynamic arrays. */
  async function withMetadata(sheetData: string): Promise<Uint8Array<ArrayBuffer>> {
    const base = await JSZip.loadAsync(await xlsx(""));
    const types = await base.file("[Content_Types].xml")!.async("text");
    const relationships = await base.file("xl/_rels/workbook.xml.rels")!.async("text");
    return await xlsx(sheetData, {
      parts: {
        "xl/metadata.xml":
          '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray"><metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes><futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata><cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>',
        "[Content_Types].xml": types.replace(
          "</Types>",
          '<Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/></Types>',
        ),
        "xl/_rels/workbook.xml.rels": relationships.replace(
          "</Relationships>",
          '<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/></Relationships>',
        ),
      },
    });
  }
  const array = (reference: string, formula: string, value: string) =>
    `<c r="${reference.split(":")[0]}" cm="1"><f t="array" ref="${reference}">${formula}</f>${value}</c>`;

  test("keep the values the file saved, and are listed", async () => {
    const source = await withMetadata(
      [
        row(
          1,
          `<c r="A1"><v>1</v></c>${array("C1:C3", "_xlfn._xlws.FILTER(A1:A3,A1:A3&gt;0)", "<v>1</v>")}${array("E1", "_xlfn.XLOOKUP(2,A1:A3,A1:A3)", "<v>2</v>")}`,
        ),
        row(2, '<c r="A2"><v>2</v></c><c r="C2"><v>2</v></c>'),
        row(3, '<c r="A3"><v>3</v></c><c r="C3"><v>3</v></c><c r="D3"><f>C3+1</f><v>4</v></c>'),
      ].join(""),
    );
    const imported = await SpreadsheetFile.importXlsx(source);
    const sheet = cellsOf(imported);
    expect(sheet.getRange("C1:E3").values).toEqual([
      [1, null, 2],
      [2, null, null],
      [3, 4, null],
    ]);
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: { cells: ["S!C1:C3", "S!E1"], more: 0 },
      empty: NONE,
    });
    expect(leftOutOnImport(imported)).toContain("formulas");
    expect(await (await SpreadsheetFile.exportXlsx(imported)).bytes()).toEqual(source);

    // An edit to the source changes no kept value, and none comes back as a formula.
    sheet.getRange("A1:A3").values = [[7], [8], [9]];
    expect(sheet.getRange("C1:C3").values).toEqual([[1], [2], [3]]);
    expect(sheet.getRange("C1:E1").formulas).toEqual([[null, null, null]]);
    await expect(SpreadsheetFile.exportXlsx(imported)).rejects.toMatchObject({
      name: "SpreadsheetFidelityError",
    });
    const reopened = await SpreadsheetFile.importXlsx(
      await SpreadsheetFile.exportXlsx(imported, { unsupportedContent: "discard" }),
    );
    expect(cellsOf(reopened).getRange("C1:C3").values).toEqual([[1], [2], [3]]);
    expect(cellsOf(reopened).getRange("C1:E1").formulas).toEqual([[null, null, null]]);
    expect(formulaValuesOnImport(reopened)).toBeUndefined();
  });

  test("say which cells had no saved value", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await withMetadata(
        [
          row(
            1,
            `${array("A1:A3", "_xlfn.UNIQUE(H1:H9)", "<v>1</v>")}${array("C1:D2", "_xlfn.UNIQUE(H1:H9)", "")}`,
          ),
          row(3, '<c r="A3" t="str"><v></v></c>'),
        ].join(""),
      ),
    );
    expect(cellsOf(imported).getRange("A1:A3").values).toEqual([[1], [null], [""]]);
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: { cells: ["S!A1", "S!A3"], more: 0 },
      empty: { cells: ["S!A2", "S!C1:D2"], more: 0 },
    });
  });

  test("hold a supported formula that fills several cells as values", async () => {
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        row(
          1,
          '<c r="A1"><v>2</v></c><c r="B1"><f t="array" ref="B1:B2">A1*2</f><v>4</v></c><c r="C1"><f>A1*3</f><v>6</v></c>',
        ) + row(2, '<c r="B2"><v>4</v></c>'),
      ),
    );
    const sheet = cellsOf(imported);
    expect(sheet.getRange("B1:C1").formulas).toEqual([[null, "=A1*3"]]);
    expect(formulaValuesOnImport(imported)?.saved.cells).toEqual(["S!B1:B2"]);
    sheet.getRange("A1").values = [[10]];
    expect(sheet.getRange("B1:C2").values).toEqual([
      [4, 30],
      [4, null],
    ]);
  });

  test("keep the saved value of a one-cell array, which an ordinary formula would change", async () => {
    const formulas: Array<[string, string, number]> = [
      ['ref="C1"', "SUM(A1:A3*2)", 12],
      ['ref="C2"', "SUM(IF(A1:A3&gt;1,A1:A3))", 5],
      ["", "MAX(A1:A3*A1:A3)", 9],
    ];
    const imported = await SpreadsheetFile.importXlsx(
      await xlsx(
        formulas
          .map(([reference, formula, value], index) => {
            const at = index + 1;
            const blank = `<c r="E${at}" t="str"><f t="array" ref="E${at}">IF(A1:A3=9,1,"")</f><v></v></c>`;
            const missing = `<c r="F${at}"><f t="array" ref="F${at}">SUM(A1:A3)</f></c>`;
            return row(
              at,
              `<c r="A${at}"><v>${at}</v></c><c r="C${at}"><f t="array" ${reference}>${formula}</f><v>${value}</v></c>${blank}${missing}`,
            );
          })
          .join(""),
      ),
    );
    const sheet = cellsOf(imported);
    const kept = formulas.map(([, , value]) => [value, null, "", null]);
    expect(sheet.getRange("C1:F3").values).toEqual(kept);
    expect(sheet.getRange("C1:F3").formulas.flat()).toEqual(Array(12).fill(null));
    expect(formulaValuesOnImport(imported)).toEqual({
      saved: { cells: ["S!C1:C3", "S!E1:E3"], more: 0 },
      empty: { cells: ["S!F1:F3"], more: 0 },
    });
    sheet.getRange("A1").values = [[10]];
    expect(sheet.getRange("C1:F3").values).toEqual(kept);
  });

  test("are refused when they reach outside the file", async () => {
    for (const formula of [
      'HYPERLINK("http://example.test")',
      'HYPERLINK("#S!A1","up")',
      '_xlfn.WEBSERVICE("x")',
      "_xlfn._xlws.FILTER([1]S!A1:A3,1)",
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(await withMetadata(row(1, array("A1:A2", formula, "<v>1</v>")))),
      ).rejects.toMatchObject({ name: "SpreadsheetSecurityError", code: "active-content" });
    }
  });

  test("are refused quickly when their range is malformed or too large", async () => {
    const formula = "_xlfn._xlws.FILTER(H1:H9,1)";
    const cases: Array<[string, string]> = [
      [
        "invalid-package",
        row(2, `<c r="A2"><f t="array" ref="nowhere">${formula}</f><v>1</v></c>`),
      ],
      ["invalid-package", row(2, `<c r="A2"><f t="array" ref="A1:A3">${formula}</f><v>1</v></c>`)],
      [
        "invalid-package",
        row(2, `<c r="A2"><f t="array" ref="A2:XFE2">${formula}</f><v>1</v></c>`),
      ],
      [
        "limit-exceeded",
        row(1, `<c r="A1"><f t="array" ref="A1:XFD1048576">${formula}</f><v>1</v></c>`),
      ],
      [
        "limit-exceeded",
        Array.from({ length: 2_000 }, (_, index) =>
          row(
            index + 1,
            `<c r="A${index + 1}"><f t="array" ref="A${index + 1}:Z${index + 500}">${formula}</f></c>`,
          ),
        ).join(""),
      ],
      [
        "invalid-package",
        row(
          1,
          `<c r="A1"><r><x:c xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/></r><f t="array" ref="A1:CV100000">1+1</f><v>2</v></c>`,
        ),
      ],
    ];
    for (const [code, sheetData] of cases) {
      const source = await withMetadata(sheetData);
      const load = spyOn(ExcelJS.Workbook.prototype, "addWorksheet");
      const started = performance.now();
      try {
        await expect(SpreadsheetFile.importXlsx(source)).rejects.toMatchObject({
          name: "SpreadsheetSecurityError",
          code,
        });
        expect(load).not.toHaveBeenCalled();
      } finally {
        load.mockRestore();
      }
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });
});

test("tells formulas that reach outside a workbook from other unsupported ones", () => {
  for (const formula of [
    "Table1[Amount]",
    "SUM(Table1[[#This Row],[Q1]:[Q4]])",
    "Table1['#Items]+1",
    "SUM(Jan:Mar!A1)",
    "SUM('Jan 1:Mar 1'!A1)",
    '__xludf.DUMMYFUNCTION("UNIQUE(A1:A3)")',
    'SUMIF(A:A,"a|b")',
    'IF(A1="x]y!z",VLOOKUP(1,A1:B2,2),0)',
    "{=TRANSPOSE(A1:B1)}",
    "Myimage(A1)",
    "SUMIF(Image!A1:A3,1)",
    "SUMIF(AI:AI,1)",
    "SUMIF($PY:$PY,1)+SUMIF(RTD:RTD,1)",
    "MEDIAN(Open)",
    "SUM(Prices[Open (USD)])",
    "LET(_xlpm.x,Prices[Open],_xlpm.x)",
    "LET(_xlpm.run,A1,_xlpm.run+1)",
    "LET(_xlpm.x,SUM(AI:AI),_xlpm.x+Image!A1)",
    "SUM(Table1[2024]*Sheet1!A1)",
    "PY1+AI20+MEDIAN(A1)",
    "LET(x,'Open Orders'!A1,x*2)",
    "XLOOKUP(5,'Run (old)'!A:A,'Run (old)'!A:A)",
    "'My Sheet'!A1+SUM(T[Open (USD)])",
    "LET(x,AI$1,x+A1)",
    'LET(x,A1,x&" ["&B1&"] | "&C1)',
    'TEXTJOIN(" | ",TRUE,A1:C1)&" ["&B1&"]"',
    'LET(n,A1,"Open ("&n&") ["&B1&"]")',
  ]) {
    expect(() => validateSupportedFormula(formula)).toThrow();
    expect([formula, isActiveFormula(formula)]).toEqual([formula, false]);
  }
  for (const formula of [
    "[1]Sheet1!A1",
    "SUM([1]Jan:Mar!A1)",
    "[1]!Rate",
    "[Book.xlsx]Sheet1!A1",
    "'[Book.xlsx]It''s'!A1",
    "Table1['#Items]+'[Book.xlsx]S'!A1",
    "'\\\\server\\share\\[Book.xlsx]S'!A1",
    "cmd|' /c calc'!A1",
    'webservice ("x")',
    "LET(x,'Open Orders'!A1,WEBSERVICE(x))",
    "LET(f,WEBSERVICE,f('Open Orders'!A1))",
    "'a'&WEBSERVICE(A1)&'b'!A1",
    'SUM(T[a"b])&WEBSERVICE("x")',
    '" ["&T[a"b]&WEBSERVICE("x")',
    "'It''s ['!A1&T['#a]&WEBSERVICE(A1)",
    '_x0057_EBSERVICE("x")',
    '_xldudf_Addin("x")',
    'SQL.EXEC.QUERY("a","b")',
    '_xlfn.WEBSERVICE("x")',
    '_xlfn.IMAGE("x")',
    'HYPERLINK("x","y")',
    'RTD("a",,"b")',
    '_xll.Addin("x")',
    'IMPORTXML("x","y")',
    'CUBEVALUE("a","b")',
    'TRANSLATE("a","en","es")',
    'IMPORTCSV("x")',
    'AI("x")',
    '(IMAGE)("x")',
    'LET(_xlpm.f,IMAGE,_xlpm.f("x"))',
    'LET(_xlpm.f,_xlfn._xleta.IMAGE,_xlpm.f("x"))',
    "BYROW(A1:A3,_xlfn._xleta.WEBSERVICE)",
    "MEDIAN([1]S-1!A1)",
    "[1]Sheet 1!A1",
  ]) {
    expect([formula, isActiveFormula(formula)]).toEqual([formula, true]);
  }
  // Doubled quotes make a name's start ambiguous; the answer must still come quickly.
  expect(isActiveFormula("''!".repeat(2_700))).toBeBoolean();
});
