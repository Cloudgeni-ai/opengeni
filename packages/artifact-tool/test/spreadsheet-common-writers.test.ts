import { describe, expect, spyOn, test } from "bun:test";
import { createRequire } from "node:module";

import JSZip from "jszip";

import { leftOutOnImport } from "../src/office-left-out";
import type { Workbook } from "../src/spreadsheet";
import { formatCellAddress } from "../src/spreadsheet-address";
import { SpreadsheetFile } from "../src/spreadsheet-file";

// ExcelJS ships no types for its internals.
const RowXform = createRequire(import.meta.url)("exceljs/lib/xlsx/xform/sheet/row-xform.js") as {
  prototype: { reconcile(...args: unknown[]): unknown };
};

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const SPREADSHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const MACROS = "application/vnd.ms-office.vbaProject";

type Options = {
  /** Text before the root of the sheet. */
  lead?: string;
  extra?: string;
  sharedStrings?: string;
  date1904?: boolean;
  styles?: string;
  types?: string;
  bookType?: string;
  parts?: Record<string, string>;
  sheetType?: string;
};

const DATE_STYLES = `<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`;

function packageOf(sheetData: string, options: Options = {}): JSZip {
  const { lead = "", extra = "", sharedStrings, date1904, styles = DATE_STYLES } = options;
  const zip = new JSZip();
  const shared = sharedStrings === undefined ? "" : sharedStrings;
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${options.types ?? ""}<Override PartName="/xl/workbook.xml" ContentType="${options.bookType ?? `${SPREADSHEET}.sheet.main+xml`}"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${options.sheetType ?? `${SPREADSHEET}.worksheet+xml`}"/><Override PartName="/xl/styles.xml" ContentType="${SPREADSHEET}.styles+xml"/>${shared && `<Override PartName="/xl/sharedStrings.xml" ContentType="${SPREADSHEET}.sharedStrings+xml"/>`}</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="${MAIN}" xmlns:r="${OFFICE}"><workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OFFICE}/styles" Target="styles.xml"/>${shared && `<Relationship Id="rId3" Type="${OFFICE}/sharedStrings" Target="sharedStrings.xml"/>`}</Relationships>`,
  );
  zip.file("xl/styles.xml", styles);
  if (shared) zip.file("xl/sharedStrings.xml", `<sst xmlns="${MAIN}">${shared}</sst>`);
  zip.file(
    "xl/worksheets/sheet1.xml",
    `${lead}<worksheet xmlns="${MAIN}" xmlns:x="${MAIN}" xmlns:o="urn:other"><sheetData>${sheetData}</sheetData>${extra}</worksheet>`,
  );
  for (const [name, content] of Object.entries(options.parts ?? {})) zip.file(name, content);
  return zip;
}

const bytesOf = (zip: JSZip) =>
  zip.generateAsync({ type: "uint8array" }) as Promise<Uint8Array<ArrayBuffer>>;
const open = async (sheetData: string, options?: Options): Promise<Workbook> =>
  SpreadsheetFile.importXlsx(await bytesOf(packageOf(sheetData, options)));
const sheetOf = (workbook: Workbook) => workbook.worksheets.items[0]!;
const row = (index: number, cells: string): string => `<row r="${index}">${cells}</row>`;
const inline = (address: string, body: string): string =>
  `<c r="${address}" t="inlineStr"><is>${body}</is></c>`;

/** Edits a workbook, exports it without what cannot be kept, and opens the result. */
async function reopen(workbook: Workbook): Promise<Workbook> {
  sheetOf(workbook).getRange("H20").values = [["edited"]];
  const file = await SpreadsheetFile.exportXlsx(workbook, { unsupportedContent: "discard" });
  return SpreadsheetFile.importXlsx(new Uint8Array(await file.arrayBuffer()));
}

describe("a macro type that is only declared", () => {
  const declared = `<Default Extension="bin" ContentType="${MACROS}"/>`;

  test("does not refuse a workbook without macros", async () => {
    const workbook = await open(row(1, '<c r="A1"><v>7</v></c>'), { types: declared });
    expect(sheetOf(workbook).getRange("A1").values).toEqual([[7]]);

    sheetOf(workbook).getRange("A2").values = [[8]];
    const file = await SpreadsheetFile.exportXlsx(workbook, { unsupportedContent: "discard" });
    const exported = await JSZip.loadAsync(await file.arrayBuffer());
    expect(await exported.file("[Content_Types].xml")!.async("text")).not.toContain("vba");
    expect(Object.keys(exported.files).filter((name) => name.endsWith(".bin"))).toEqual([]);
  });

  test.each([
    ["a macro part", { types: declared, parts: { "xl/vbaProject.bin": "x" } }],
    ["another part of that type", { types: declared, parts: { "xl/other.bin": "x" } }],
    ["a macro part of another type", { parts: { "xl/vbaProject.bin": "x" } }],
    [
      "a part named with that type",
      {
        types: `<Override PartName="/xl/other.xml" ContentType="${MACROS}"/>`,
        parts: { "xl/other.xml": "<a/>" },
      },
    ],
    [
      "a macro-enabled workbook part",
      { bookType: "application/vnd.ms-excel.sheet.macroEnabled.main+xml" },
    ],
    ["a macro sheet", { sheetType: "application/vnd.ms-excel.macrosheet+xml" }],
    ["an international macro sheet", { sheetType: "application/vnd.ms-excel.intlmacrosheet+xml" }],
    [
      "a macro sheet declared as a worksheet",
      {
        parts: {
          "xl/worksheets/sheet1.xml": `<m:macrosheet xmlns="${MAIN}" xmlns:m="http://schemas.microsoft.com/office/excel/2006/main"><sheetData/></m:macrosheet>`,
        },
      },
    ],
  ] as [string, Options][])("still refuses %s", async (_name, options) => {
    await expect(open(row(1, '<c r="A1"><v>7</v></c>'), options)).rejects.toMatchObject({
      name: "SpreadsheetSecurityError",
    });
  });
});

describe("unknown elements in a sheet's data", () => {
  test("are left out, and every cell around them is kept", async () => {
    const other = '<o:note a="1">text<o:b/></o:note>';
    const workbook = await open(
      [
        other,
        row(
          1,
          `<c r="A1"><v>1</v></c>${other}<c r="B1"><v>2</v>${other}</c><j/><c r="C1"><f>A1+B1</f><v>3</v></c>`,
        ),
        "<j/>",
        row(2, `${other}${inline("A2", `<t>left </t>${other}`)}<c r="B2">${other}<v>5</v></c>`),
        row(3, '<c r="A3"><v>6</v></c>'),
      ].join(""),
    );
    const values = [
      [1, 2, 3],
      ["left ", 5, null],
      [6, null, null],
    ];
    expect(sheetOf(workbook).getRange("A1:C3").values).toEqual(values);
    expect(sheetOf(workbook).getRange("C1").formulas).toEqual([["=A1+B1"]]);

    // They are not kept, so an edited export says so unless told to go on.
    sheetOf(workbook).getRange("H1").values = [[1]];
    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toThrow("unsupportedContent");
    expect(sheetOf(await reopen(workbook)).getRange("A1:C3").values).toEqual(values);
  });

  test("do not make rows be read again", async () => {
    const reconcile = spyOn(RowXform.prototype, "reconcile");
    try {
      const cells = Array.from(
        { length: 400 },
        (_, index) => `<c r="${formatCellAddress({ row: 0, col: index })}"><v>${index}</v></c><j/>`,
      );
      const workbook = await open(
        `${row(1, cells.join(""))}<j/>${row(2, '<c r="A2"><v>9</v></c>')}`,
      );
      expect(sheetOf(workbook).getRange("A1:C1").values).toEqual([[0, 1, 2]]);
      expect(sheetOf(workbook).getRange("A2").values).toEqual([[9]]);
      expect(reconcile).toHaveBeenCalledTimes(2);
    } finally {
      reconcile.mockRestore();
    }
  });

  test.each([
    ["cells inside them", row(1, '<j><c r="A1"><v>1</v></c></j>')],
    ["rows inside them", '<j><row r="1"/></j>'],
    ["cells outside a row", '<c r="A1"><v>1</v></c>'],
    ["elements inside a value", row(1, '<c r="A1"><v>1<j/>2</v></c>')],
    ["elements inside a text", row(1, inline("A1", "<t>a<j/>b</t>"))],
    ["a value with a prefix", row(1, '<c r="A1"><x:v>1</x:v></c>')],
    ["a row with a prefix", '<x:row r="1"><c r="A1"><v>1</v></c></x:row>'],
  ])("refuse %s", async (_name, sheetData) => {
    await expect(open(sheetData)).rejects.toMatchObject({ code: "invalid-package" });
  });

  // Each of these shifts or replaces rows, so dates would land in other cells.
  const day = (index: number) => row(index, `<c r="A${index}" t="d"><v>2024-0${index}-02</v></c>`);
  test.each([
    ["other sheet data between rows", `${day(1)}<j><sheetData/></j>${day(2)}`, ""],
    ["prefixed sheet data between rows", `${day(1)}<x:sheetData/>${day(2)}`, ""],
    [
      "sheet data in a text",
      `${day(1)}${row(2, inline("A2", "<r><sheetData/><t>a</t></r>"))}${day(3)}`,
      "",
    ],
    ["a row in a text", `${row(1, inline("A1", "<r><row/><t>a</t></r>"))}${day(2)}`, ""],
    ["a run in a run", `${row(1, inline("A1", "<r><rPr><r/></rPr><t>a</t></r>"))}${day(2)}`, ""],
    ["sheet data after the data", day(1), "<extLst><ext><sheetData/></ext></extLst>"],
    ["a second sheet data", day(1), "<sheetData/>"],
    ["a worksheet in a worksheet", day(1), "<extLst><worksheet/></extLst>"],
  ])("refuse %s", async (_name, sheetData, extra) => {
    await expect(open(sheetData, { extra })).rejects.toMatchObject({ code: "invalid-package" });
  });

  test("outside the sheet's data may use the names of rows and cells", async () => {
    const workbook = await open(`${day(1)}${day(2)}`, {
      extra: "<extLst><ext><o:row>3</o:row></ext><ext><row/></ext></extLst>",
    });
    const dates = sheetOf(workbook).getRange("A1:A2").values;
    expect(dates).toEqual(sheetOf(await open(`${day(1)}${day(2)}`)).getRange("A1:A2").values);
  });
});

describe("CDATA in cell values", () => {
  test("is read as the text it is", async () => {
    const workbook = await open(
      [
        row(
          1,
          `<c r="A1"><v>1<![CDATA[2]]>3</v></c>${inline("B1", "<t>a<![CDATA[<b> & ]]&gt;]]>c</t>")}<c r="C1" t="s"><v>0</v></c>`,
        ),
        row(
          2,
          `<c r="A2" t="str"><v><![CDATA[x]]></v></c>${inline("B2", "<r><t>rich <![CDATA[<r>]]></t></r>")}<c r="C2" t="s"><v><![CDATA[1]]></v></c>`,
        ),
        row(3, `${inline("A3", "<t><!-- <![CDATA[ -->kept<!-- ]]> --></t>")}`),
      ].join(""),
      { sharedStrings: "<si><t>s<![CDATA[&amp;]]></t></si><si><t>plain</t></si>" },
    );
    const values = [
      [123, "a<b> & ]]&gt;c", "s&amp;"],
      ["x", "rich <r>", "plain"],
      ["kept", null, null],
    ];
    expect(sheetOf(workbook).getRange("A1:C3").values).toEqual(values);
    expect(leftOutOnImport(workbook)).toEqual(["formatting"]);
    expect(sheetOf(await reopen(workbook)).getRange("A1:C3").values).toEqual(values);
  });

  test("still cannot hide a formula", async () => {
    await expect(
      open(row(1, '<c r="A1"><f><![CDATA[1+1]]></f><v>2</v></c>')),
    ).rejects.toMatchObject({ code: "unsafe-xml" });
  });

  test("and left-out elements keep the text around them", async () => {
    const workbook = await open(
      `\r\n${row(1, `${inline("A1", "<t>\u{1f600}é</t>")}<j>\u{1f600}\r\n</j>\r\n${inline("B1", "<t><![CDATA[\u{1f600}]]>é</t><j/>")}`)}`,
      { lead: '\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n' },
    );
    expect(sheetOf(workbook).getRange("A1:B1").values).toEqual([["\u{1f600}é", "\u{1f600}é"]]);
  });
});

describe("input rules with values", () => {
  const rule = (sqref: string, type: string, ...operands: string[]): string =>
    `<dataValidation type="${type}" operator="between" sqref="${sqref}">${operands.map((value, index) => `<formula${index + 1}>${value}</formula${index + 1}>`).join("")}</dataValidation>`;
  const rules = (...items: string[]) => ({
    extra: `<dataValidations count="${items.length}">${items.join("")}</dataValidations>`,
  });
  const cells = [1, 2, 3, 4, 5]
    .map((index) => row(index, `<c r="A${index}"><v>1</v></c>`))
    .join("");
  const operands = (workbook: Workbook, address: string): unknown =>
    (
      sheetOf(workbook).getRange(address).dataValidation?.rule as
        | Record<string, unknown>
        | undefined
    )?.formulae;

  test.each([
    [false, "45292.5", "45657"],
    [true, "43830.5", "44195"],
  ])("keep literal dates (1904 system: %p)", async (date1904, first, last) => {
    const workbook = await open(cells, {
      ...rules(rule("A1", "date", first, last), rule("A2", "whole", "1", "10")),
      date1904,
    });
    const dates = ["2024-01-01T12:00:00.000Z", "2024-12-31T00:00:00.000Z"];
    expect(operands(workbook, "A1")).toEqual(dates);
    expect(operands(workbook, "A2")).toEqual([1, 10]);

    const reopened = await reopen(workbook);
    expect(operands(reopened, "A1")).toEqual(dates);
    expect(operands(reopened, "A2")).toEqual([1, 10]);
  });

  test("are dropped with a note when an operand is not a plain value", async () => {
    const workbook = await open(
      cells,
      rules(
        rule("A1", "date", "B1"),
        rule("A2", "date", "DATE(2024,1,1)"),
        rule("A3", "whole", "1E3"),
        rule("A4", "date", "3000000"),
        rule("A5", "decimal", "0.5", "1.5"),
      ),
    );
    for (const address of ["A1", "A2", "A3", "A4"]) {
      expect(sheetOf(workbook).getRange(address).dataValidation ?? null).toBeNull();
    }
    expect(operands(workbook, "A5")).toEqual([0.5, 1.5]);
    expect(leftOutOnImport(workbook)).toEqual(["input_rules"]);
    sheetOf(workbook).getRange("H1").values = [[1]];
    await expect(SpreadsheetFile.exportXlsx(workbook)).rejects.toThrow("unsupportedContent");
  });

  test("inside unknown elements go with them", async () => {
    const workbook = await open(
      row(1, `<c r="A1"><v>1</v></c><j>${rule("A1", "date", "B1")}</j><c r="B1"><v>2</v></c>`),
    );
    expect(sheetOf(workbook).getRange("A1:B1").values).toEqual([[1, 2]]);
    expect(sheetOf(workbook).getRange("A1").dataValidation ?? null).toBeNull();
  });
});

describe("files with a simple writer's shortcuts", () => {
  test("open without any styles", async () => {
    const workbook = await open(row(1, '<c r="A1"><v>1</v></c>'), {
      styles: `<styleSheet xmlns="${MAIN}"></styleSheet>`,
    });
    expect(sheetOf(workbook).getRange("A1").values).toEqual([[1]]);
    expect(sheetOf(await reopen(workbook)).getRange("A1").values).toEqual([[1]]);
  });

  test("open when an entry reserves room for ZIP64 sizes, if they agree", async () => {
    const source = await bytesOf(packageOf(row(1, '<c r="A1"><v>1</v></c>')));
    const reserved = reserveZip64(source, "xl/worksheets/sheet1.xml");
    const workbook = await SpreadsheetFile.importXlsx(reserved);
    expect(sheetOf(workbook).getRange("A1").values).toEqual([[1]]);

    const changes: Array<(view: DataView, header: number, extra: number) => void> = [
      (view, _header, extra) => view.setUint8(extra + 4, view.getUint8(extra + 4) ^ 1),
      (view, _header, extra) => view.setUint8(extra + 12, view.getUint8(extra + 12) ^ 1),
      (view, _header, extra) => view.setUint8(extra + 11, 1),
      (view, _header, extra) => view.setUint16(extra, 0x9999, true),
      (view, header) => view.setUint8(header + 14, view.getUint8(header + 14) ^ 1),
      (view, header) => view.setUint32(header + 18, 1, true),
      (view, header) => view.setUint32(header + 22, 1, true),
    ];
    for (const change of changes) {
      const bytes = reserved.slice();
      const { header, extra } = localEntry(bytes, "xl/worksheets/sheet1.xml");
      change(new DataView(bytes.buffer), header, extra);
      await expect(SpreadsheetFile.importXlsx(bytes)).rejects.toMatchObject({
        name: "SpreadsheetSecurityError",
      });
    }
  });
});

function centralOffsets(view: DataView): { end: number; entries: number[] } {
  const end = view.byteLength - 22;
  const entries: number[] = [];
  let offset = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left -= 1) {
    entries.push(offset);
    offset +=
      46 +
      view.getUint16(offset + 28, true) +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
  }
  return { end, entries };
}

function localEntry(bytes: Uint8Array<ArrayBuffer>, name: string) {
  const view = new DataView(bytes.buffer);
  const central = centralOffsets(view).entries.find((offset) => {
    const length = view.getUint16(offset + 28, true);
    return new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + length)) === name;
  })!;
  const header = view.getUint32(central + 42, true);
  return { central, header, extra: header + 30 + view.getUint16(header + 26, true) };
}

/** Moves an entry's sizes to a ZIP64 field in its local header, as streaming writers do. */
function reserveZip64(source: Uint8Array<ArrayBuffer>, name: string): Uint8Array<ArrayBuffer> {
  const { central, header, extra } = localEntry(source, name);
  const from = new DataView(source.buffer);
  const field = new DataView(new ArrayBuffer(20));
  field.setUint16(0, 1, true);
  field.setUint16(2, 16, true);
  field.setBigUint64(4, BigInt(from.getUint32(central + 24, true)), true);
  field.setBigUint64(12, BigInt(from.getUint32(central + 20, true)), true);
  const bytes = new Uint8Array(source.byteLength + 20);
  bytes.set(source.subarray(0, extra));
  bytes.set(new Uint8Array(field.buffer), extra);
  bytes.set(source.subarray(extra), extra + 20);
  const view = new DataView(bytes.buffer);
  view.setUint32(header + 18, 0xffffffff, true);
  view.setUint32(header + 22, 0xffffffff, true);
  view.setUint16(header + 28, 20, true);
  const end = view.byteLength - 22;
  view.setUint32(end + 16, view.getUint32(end + 16, true) + 20, true);
  for (const offset of centralOffsets(view).entries) {
    const local = view.getUint32(offset + 42, true);
    if (local > header) view.setUint32(offset + 42, local + 20, true);
  }
  return bytes;
}
