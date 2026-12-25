import { describe, expect, test } from "bun:test";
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
            '<c r="D5"><v>6</v></c><c r="E5"><f t="dataTable" ref="E5:E5" r1="A1"/><v>9</v></c>',
          ),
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
      saved: { cells: ["S!C1:C3", "S!A2:A3", "S!D4", "S!E5"], more: 0 },
      empty: NONE,
    });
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
    ]) {
      await expect(
        SpreadsheetFile.importXlsx(await xlsx(row(1, `<c r="A1"><f>${formula}</f><v>1</v></c>`))),
      ).rejects.toMatchObject({ code: "active-content" });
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
    '_xlfn.WEBSERVICE("x")',
    '_xlfn.IMAGE("x")',
    'HYPERLINK("x","y")',
    'RTD("a",,"b")',
    '_xll.Addin("x")',
    'IMPORTXML("x","y")',
    'CUBEVALUE("a","b")',
  ]) {
    expect([formula, isActiveFormula(formula)]).toEqual([formula, true]);
  }
  // Doubled quotes make a name's start ambiguous; the answer must still come quickly.
  expect(isActiveFormula("''!".repeat(2_700))).toBeBoolean();
});
