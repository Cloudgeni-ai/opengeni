import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { type Document, DocumentTextRun } from "../src/document";
import { exportDocx, importDocx } from "../src/document-docx-codec";
import { DocxImportError, importDocx as readDocx } from "../src/document-docx-import";
import { UnsupportedArtifactFeatureError } from "../src/errors";
import { leftOutOnImport } from "../src/office-left-out";
import { type DocxFixture, asArrayBuffer, docxFixture } from "./docx-package-fixture";

type RunJson = { text: string; style?: Record<string, unknown> };
type BlockJson = {
  kind: string;
  runs?: RunJson[];
  style?: Record<string, unknown>;
};

const blocksOf = (document: Document): BlockJson[] =>
  JSON.parse(JSON.stringify(document.toJSON())).blocks as BlockJson[];

/** The blocks without their ids, which differ between two files with the same content. */
const contentOf = (document: Document): unknown =>
  JSON.parse(
    JSON.stringify(blocksOf(document), (key, value: unknown) => (key === "id" ? undefined : value)),
  );

const load = async (input: DocxFixture): Promise<BlockJson[]> =>
  blocksOf(await importDocx(asArrayBuffer(await docxFixture(input))));

async function refusal(input: DocxFixture | Uint8Array): Promise<string> {
  const bytes = input instanceof Uint8Array ? input : await docxFixture(input);
  try {
    await importDocx(asArrayBuffer(bytes));
  } catch (error) {
    if (error instanceof DocxImportError || error instanceof UnsupportedArtifactFeatureError)
      return error.message;
    throw error;
  }
  return "imported";
}

const style = (id: string, name: string, properties: string, type = "paragraph", extra = "") =>
  `<w:style w:type="${type}" w:styleId="${id}"${extra}><w:name w:val="${name}"/>${properties}</w:style>`;
const NORMAL = style("Normal", "Normal", "", "paragraph", ' w:default="1"');
const paragraph = (text: string, properties = "", runProperties = ""): string =>
  `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}<w:r>${runProperties && `<w:rPr>${runProperties}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const defaults = (run: string, block = ""): string =>
  `<w:docDefaults><w:rPrDefault><w:rPr>${run}</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>${block}</w:pPr></w:pPrDefault></w:docDefaults>`;
const THEME_FONTS = `<w:rFonts w:asciiTheme="minorHAnsi" w:eastAsiaTheme="minorEastAsia" w:hAnsiTheme="minorHAnsi" w:cstheme="minorBidi"/>`;
const theme = (latin = "Calibri", eastAsia = "", complexScript = ""): string => {
  const fonts = `<a:latin typeface="${latin}"/><a:ea typeface="${eastAsia}"/><a:cs typeface="${complexScript}"/><a:font script="Jpan" typeface="MS Mincho"/>`;
  return `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:accent1><a:srgbClr val="4F81BD"/></a:accent1></a:clrScheme><a:fontScheme name="Office"><a:majorFont>${fonts}</a:majorFont><a:minorFont>${fonts}</a:minorFont></a:fontScheme></a:themeElements></a:theme>`;
};

describe("a document python-docx saves with its default template", () => {
  const file = async (): Promise<Uint8Array<ArrayBuffer>> =>
    new Uint8Array(
      await Bun.file(
        new URL("./fixtures/python-docx-default.docx", import.meta.url).pathname,
      ).arrayBuffer(),
    );
  async function rewritten(part: string, from: string, to: string): Promise<Uint8Array> {
    const zip = await JSZip.loadAsync(await file());
    const before = await zip.file(part)!.async("string");
    expect(before).toContain(from);
    zip.file(part, before.replace(from, to));
    return await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  }

  test("imports with the formatting Word shows", async () => {
    const blocks = blocksOf(await importDocx(asArrayBuffer(await file())));
    expect(
      blocks.map((block) => block.runs?.map((run) => run.text).join("") ?? block.kind),
    ).toEqual([
      ...[1, 2, 3, 4, 5, 6].flatMap((level) => [`Heading ${level}`, `Text under heading ${level}`]),
      "",
      "Bold and italic",
      "pageBreak",
      "Last",
    ]);
    const headings = blocks.filter((block) => block.style?.headingLevel !== undefined);
    const shared = { spaceAfterPt: 0, lineHeight: 1.15, keepNext: true };
    expect(headings.map((block) => block.style)).toEqual(
      [24, 10, 10, 10, 10, 10].map((spaceBeforePt, index) => ({
        headingLevel: index + 1,
        spaceBeforePt,
        ...shared,
      })),
    );
    expect(headings.map((block) => block.runs?.[0]?.style)).toEqual([
      { fontFamily: "Calibri", fontSizePt: 14, color: "#365F91", bold: true },
      { fontFamily: "Calibri", fontSizePt: 13, color: "#4F81BD", bold: true },
      { fontFamily: "Calibri", fontSizePt: 11, color: "#4F81BD", bold: true },
      { fontFamily: "Calibri", fontSizePt: 11, color: "#4F81BD", bold: true, italic: true },
      { fontFamily: "Calibri", fontSizePt: 11, color: "#243F60" },
      { fontFamily: "Calibri", fontSizePt: 11, color: "#243F60", italic: true },
    ]);
    const body = { fontFamily: "Cambria", fontSizePt: 11 };
    expect(blocks[1]).toMatchObject({
      runs: [{ text: "Text under heading 1", style: body }],
      style: { spaceAfterPt: 10, lineHeight: 1.15 },
    });
    // An empty paragraph keeps the height of its text.
    expect(blocks[12]?.runs).toEqual([{ text: "", style: body }]);
    expect(blocks[13]?.runs).toEqual([
      { text: "Bold ", style: { ...body, bold: true } },
      { text: "and italic", style: { ...body, italic: true } },
    ]);
  });

  test("exports unchanged bytes, and keeps its content through an edited export", async () => {
    const source = await file();
    const imported = await importDocx(asArrayBuffer(source));
    expect(new Uint8Array(await (await exportDocx(imported)).arrayBuffer())).toEqual(
      new Uint8Array(source),
    );
    imported.blocks.addParagraph([
      new DocumentTextRun("Added", { fontFamily: "Cambria", fontSizePt: 11 }),
    ]);
    await expect(exportDocx(imported)).rejects.toThrow("discard opaque OOXML");
    const edited = await exportDocx(imported, { unsupportedContent: "discard" });
    expect(contentOf(await importDocx(await edited.arrayBuffer()))).toEqual(contentOf(imported));
  });

  test("stays refused once it carries active, linked or malformed content", async () => {
    const styles = "word/styles.xml";
    const cases: Record<string, [string, string, string]> = {
      entity: [styles, "<w:styles", `<!DOCTYPE x [<!ENTITY e "y">]><w:styles`],
      object: [styles, "<w:latentStyles", `<w:object/><w:latentStyles`],
      picture: [styles, `<w:name w:val="Quote"/>`, `<w:name w:val="Quote"/><w:pict/>`],
      cycle: [
        styles,
        `<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>`,
        `<w:name w:val="heading 1"/><w:basedOn w:val="Heading1"/>`,
      ],
      duplicate: [styles, `w:styleId="Heading2"`, `w:styleId="Heading1"`],
      unknownKind: [styles, `<w:style w:type="table"`, `<w:style w:type="macro"`],
      externalTheme: [
        "word/_rels/document.xml.rels",
        "<Relationship ",
        `<Relationship Id="ext" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="https://example.test/theme.xml" TargetMode="External"/><Relationship `,
      ],
      themeEntity: ["word/theme/theme1.xml", "<a:theme", `<!DOCTYPE x [<!ENTITY e "y">]><a:theme`],
    };
    for (const [name, change] of Object.entries(cases))
      expect([name, await refusal(await rewritten(...change))]).not.toEqual([name, "imported"]);
  });
});

describe("styles a document defines but does not use", () => {
  const bordered = `<w:pPr><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="4F81BD"/></w:pBdr></w:pPr>`;
  const cases: Record<string, { styles: string; use: string }> = {
    border: { styles: style("Heading1", "heading 1", bordered), use: "Heading1" },
    spacing: {
      styles: style("Heading1", "heading 1", `<w:rPr><w:spacing w:val="28"/></w:rPr>`),
      use: "Heading1",
    },
    named: { styles: style("Quote", "Quote", ""), use: "Quote" },
    parent: {
      styles: `${style("Base", "Base", bordered)}${style("Heading1", "heading 1", `<w:basedOn w:val="Base"/>`)}`,
      use: "Heading1",
    },
    table: { styles: style("Grid", "Table Grid", "<w:tblPr/>", "table"), use: "Grid" },
  };

  test("are refused only when text uses them", async () => {
    for (const [name, { styles, use }] of Object.entries(cases)) {
      expect([name, await refusal({ styles: NORMAL + styles })]).toEqual([name, "imported"]);
      expect([
        name,
        await refusal({
          styles: NORMAL + styles,
          body: paragraph("Text", `<w:pStyle w:val="${use}"/>`),
        }),
      ]).not.toEqual([name, "imported"]);
    }
  });

  test("are refused when they are the default of all text", async () => {
    const byDefault = style("Normal", "Normal", bordered, "paragraph", ' w:default="1"');
    expect(await refusal({ styles: byDefault })).toContain(
      "Unsupported paragraph properties: w:pBdr",
    );
  });

  test("still count towards the limits and must be well formed", async () => {
    const cycle = `${style("A", "A", `<w:basedOn w:val="B"/>`)}${style("B", "B", `<w:basedOn w:val="A"/>`)}`;
    expect(await refusal({ styles: cycle })).toContain("maxStyleInheritanceDepth");
    const twice = style("A", "A", "<w:rPr/><w:rPr/>");
    expect(await refusal({ styles: twice })).not.toBe("imported");
    const many = Array.from({ length: 3 }, (_, index) => style(`S${index}`, `S${index}`, bordered));
    await expect(
      importDocx(asArrayBuffer(await docxFixture({ styles: many.join("") })), {
        limits: { maxStyles: 2 },
      }),
    ).rejects.toMatchObject({ code: "limit_exceeded" });
  });

  test("a default table style with borders or padding of its own is refused once there is a table", async () => {
    const tableStyle = (properties: string): string =>
      NORMAL + style("Plain", "Normal Table", properties, "table", ' w:default="1"');
    const table = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/>`;
    const borders = tableStyle(
      `<w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>`,
    );
    expect(await refusal({ styles: borders })).toBe("imported");
    expect(await refusal({ styles: borders, body: table })).not.toBe("imported");
  });
});

describe("lists a document defines but does not use", () => {
  const level = (properties: string): string =>
    `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/>${properties}<w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>`;
  const listed = paragraph("Text", `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`);

  test("are refused only when a paragraph uses them", async () => {
    const lists = {
      font: level(`<w:numFmt w:val="decimal"/><w:rPr><w:kern w:val="2"/></w:rPr>`),
      format: level(`<w:numFmt w:val="chicago"/>`),
      style: level(`<w:numFmt w:val="decimal"/>`).replace(
        "<w:lvl ",
        `<w:numStyleLink w:val="L"/><w:lvl `,
      ),
    };
    for (const [name, numbering] of Object.entries(lists)) {
      expect([name, await refusal({ numbering })]).toEqual([name, "imported"]);
      expect([name, await refusal({ numbering, body: listed })]).not.toEqual([name, "imported"]);
    }
  });

  test("say why when a paragraph uses one the model cannot hold", async () => {
    const plain = `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>`;
    const [block] = await load({ numbering: plain, body: listed });
    expect(block?.style?.list).toEqual({ kind: "number", level: 0, instanceId: "1" });

    const override = (content: string, attributes = ""): string =>
      plain.replace(
        "</w:num>",
        `<w:lvlOverride w:ilvl="0"${attributes}>${content}</w:lvlOverride></w:num>`,
      );
    const definition = (attributes: string): string =>
      plain.replace("<w:abstractNum ", `<w:abstractNum ${attributes} `);
    const lists: Record<string, [string, string]> = {
      restart: [
        definition(
          `xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml" w15:restartNumberingAfterBreak="1"`,
        ),
        "Restarting numbering after section breaks is not represented",
      ],
      link: [
        plain.replace("<w:lvl ", `<w:numStyleLink w:val="L"/><w:lvl `),
        "Unsupported abstract numbering definition: w:numStyleLink",
      ],
      definition: [definition(`w:other="1"`), "abstract numbering definition"],
      list: [plain.replace("<w:num ", `<w:num w:other="1" `), "numbering definition"],
      overrideAttribute: [
        override(`<w:startOverride w:val="1"/>`, ` w:other="1"`),
        "numbering override",
      ],
      overrideContent: [override("<w:other/>"), "Unsupported numbering override: w:other"],
      level: [
        plain.replace("</w:pPr></w:lvl>", "</w:pPr><w:rPr><w:emboss/></w:rPr></w:lvl>"),
        "w:emboss",
      ],
    };
    for (const [name, [numbering, reason]] of Object.entries(lists)) {
      expect([name, await refusal({ numbering })]).toEqual([name, "imported"]);
      expect([name, await refusal({ numbering, body: listed })]).toEqual([
        name,
        expect.stringContaining(reason),
      ]);
    }
  });

  test("count towards a limit with every list that shares them", async () => {
    const lists = (count: number, text: string): string =>
      `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${text}"/></w:lvl></w:abstractNum>${Array.from({ length: count }, (_, index) => `<w:num w:numId="${index + 1}"><w:abstractNumId w:val="1"/></w:num>`).join("")}`;
    const limits = { maxProjectedNumberingCharacters: 4_000 };
    const run = async (numbering: string): Promise<unknown> =>
      await importDocx(asArrayBuffer(await docxFixture({ numbering })), { limits });
    await expect(run(lists(1, "x".repeat(1_000)))).resolves.toBeDefined();
    await expect(run(lists(10, "%1."))).resolves.toBeDefined();
    await expect(run(lists(4, "x".repeat(1_000)))).rejects.toMatchObject({
      code: "limit_exceeded",
    });
  });

  test("keep only a short reason when they are unsupported", async () => {
    const numbering = level(`<w:${"x".repeat(5_000)}/>`);
    expect(await refusal({ numbering })).toBe("imported");
    const { lists } = await readDocx(asArrayBuffer(await docxFixture({ numbering })));
    expect(lists[0]?.unsupported).toStartWith("Unsupported numbering level: w:xxx");
    expect(lists[0]?.unsupported).toHaveLength(300);
  });

  test("a paragraph that leaves the list of its style is imported without a list", async () => {
    const none = paragraph("Text", `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>`);
    const [block] = await load({ body: none });
    expect(block?.style?.list).toBeUndefined();
    await expect(
      load({ body: none.replace(`w:val="0"/></w:numPr>`, `w:val="7"/></w:numPr>`) }),
    ).rejects.toThrow("missing numbering 7/0");
  });
});

describe("document defaults", () => {
  test("apply below the paragraph, character and direct formatting", async () => {
    const [plain, heading] = await load({
      styles: `${defaults(`<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="Arial" w:cs="Arial"/><w:sz w:val="22"/><w:lang w:val="nb-NO"/>`, `<w:spacing w:after="160" w:line="259" w:lineRule="auto"/>`)}${NORMAL}${style("Heading1", "heading 1", `<w:pPr><w:spacing w:before="240" w:after="0"/></w:pPr><w:rPr><w:sz w:val="32"/></w:rPr>`)}`,
      body:
        paragraph("Plain") +
        paragraph("Heading", `<w:pStyle w:val="Heading1"/>`, `<w:color w:val="FF0000"/>`),
    });
    expect(plain).toMatchObject({
      runs: [{ style: { fontFamily: "Arial", fontSizePt: 11 } }],
      style: { spaceAfterPt: 8, lineHeight: 259 / 240 },
    });
    expect(heading).toMatchObject({
      runs: [{ style: { fontFamily: "Arial", fontSizePt: 16, color: "#FF0000" } }],
      style: { headingLevel: 1, spaceBeforePt: 12, spaceAfterPt: 0, lineHeight: 259 / 240 },
    });
  });

  test("that the model cannot hold are refused", async () => {
    for (const run of [
      `<w:b/>`,
      `<w:i/>`,
      `<w:strike/>`,
      `<w:spacing w:val="20"/>`,
      `<w:lang w:val="en-US" w:other="x"/>`,
    ])
      expect([run, await refusal({ styles: defaults(run) + NORMAL })]).not.toEqual([
        run,
        "imported",
      ]);
    expect(await refusal({ styles: defaults("", `<w:ind w:left="720"/>`) + NORMAL })).not.toBe(
      "imported",
    );
  });

  test("a page break keeps only the break, and is refused when more would be lost", async () => {
    const styles = defaults(`<w:sz w:val="22"/>`, `<w:spacing w:after="200"/>`) + NORMAL;
    const pageBreak = (properties = ""): string =>
      `<w:p>${properties}<w:r><w:br w:type="page"/></w:r></w:p>`;
    expect((await load({ styles, body: pageBreak() }))[0]?.kind).toBe("pageBreak");
    expect(
      await refusal({ styles, body: pageBreak(`<w:pPr><w:jc w:val="center"/></w:pPr>`) }),
    ).not.toBe("imported");
  });
});

describe("theme fonts and colors", () => {
  const themed = (text: string, themeXml: string | undefined, run = ""): DocxFixture => ({
    styles: defaults(THEME_FONTS) + NORMAL,
    body: paragraph(text, "", run),
    ...(themeXml === undefined ? {} : { theme: themeXml }),
  });
  const fontOf = async (input: DocxFixture): Promise<unknown> =>
    (await load(input))[0]?.runs?.[0]?.style?.fontFamily;

  test("resolve to the fonts the theme names", async () => {
    expect(await fontOf(themed("Text", theme()))).toBe("Calibri");
    expect(await fontOf(themed("Blåbær – “sitat”", theme()))).toBe("Calibri");
    expect(await fontOf(themed("漢字", theme("Calibri", "MS Mincho")))).toBe("MS Mincho");
    expect(
      await fontOf(themed("Text", theme(), `<w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>`)),
    ).toBe("Arial");
  });

  test("are refused when the font is not known or the text would need two", async () => {
    const reference = "Theme font references are not represented";
    expect(await refusal(themed("Text", undefined))).toContain(reference);
    expect(await refusal(themed("Text", `<a:theme xmlns:a="urn:other"/>`))).toContain(reference);
    expect(await refusal(themed("Text", theme("+mn-lt")))).toContain(reference);
    expect(await refusal(themed("Text", theme("")))).toContain(reference);
    const scripts = "text whose scripts use different or unnamed fonts";
    expect(await refusal(themed("שלום", theme()))).toContain(scripts);
    const second = `<Relationship Id="t2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`;
    expect(await refusal({ ...themed("Text", theme()), documentRelationships: second })).not.toBe(
      "imported",
    );
  });

  test("a stored color is used only when the theme resolves to it", async () => {
    const colored = (color: string): DocxFixture => ({
      theme: theme(),
      body: paragraph("Text", "", `<w:color ${color}/>`),
    });
    const [block] = await load(colored(`w:val="365F91" w:themeColor="accent1" w:themeShade="BF"`));
    expect(block?.runs?.[0]?.style?.color).toBe("#365F91");
    for (const color of [
      `w:val="FF0000" w:themeColor="accent1"`,
      `w:val="4F81BD" w:themeColor="accent9"`,
      `w:val="4F81BD" w:themeColor="accent1" w:themeShade="zz"`,
      `w:val="4F81BD" w:themeShade="BF"`,
      `w:themeColor="accent1"`,
    ])
      expect([color, await refusal(colored(color))]).not.toEqual([color, "imported"]);
  });
});

describe("formatting for single scripts", () => {
  test("complex-script formatting matters only for text in such a script", async () => {
    const bold = (text: string, extra = ""): DocxFixture => ({
      body: paragraph(text, "", `<w:b/>${extra}`),
    });
    expect((await load(bold("Text")))[0]?.runs?.[0]?.style).toEqual({ bold: true });
    expect(await refusal(bold("שלום"))).toContain("script-specific bold formatting");
    expect(await refusal(bold("שלום", "<w:bCs/>"))).toBe("imported");
  });

  test("different fonts are accepted when the text uses one of them", async () => {
    const fonts = `<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="SimSun" w:cs="Mangal"/>`;
    const [block] = await load({ body: paragraph("Text", "", fonts) });
    expect(block?.runs?.[0]?.style).toEqual({ fontFamily: "Arial" });
    expect(await refusal({ body: paragraph("Text 漢字", "", fonts) })).toContain("different");
  });
});

describe("built-in styles of translated Word versions", () => {
  test("are known by their name", async () => {
    const [block] = await load({
      styles:
        NORMAL +
        style("Overskrift1", "heading 1", `<w:pPr><w:keepLines/><w:outlineLvl w:val="0"/></w:pPr>`),
      body: paragraph("Kapittel", `<w:pStyle w:val="Overskrift1"/>`),
    });
    expect(block?.style).toEqual({ headingLevel: 1 });
  });

  test("keep-lines is still refused outside headings", async () => {
    expect(await refusal({ body: paragraph("Text", "<w:keepLines/>") })).toContain(
      "keep-lines paragraph pagination",
    );
  });
});

describe("settings the editable copy leaves out", () => {
  const LANGUAGE = `<w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="ar-SA"/>`;
  const LIGATURES = `<w14:ligatures w14:val="standardContextual"/>`;
  /** The defaults Word 365 writes into every new document. */
  const word365 = (run = ""): string =>
    defaults(
      `${THEME_FONTS}<w:kern w:val="2"/><w:sz w:val="24"/><w:szCs w:val="24"/>${LANGUAGE}${LIGATURES}${run}`,
      `<w:spacing w:after="160" w:line="278" w:lineRule="auto"/>`,
    ) + NORMAL;
  const open = async (input: DocxFixture): Promise<Document> =>
    await importDocx(asArrayBuffer(await docxFixture(input)));
  const leftOut = async (input: DocxFixture): Promise<readonly string[]> =>
    leftOutOnImport(await open(input));

  test("a new Word document imports, and says what it left out", async () => {
    const document = await open({
      styles: word365(),
      theme: theme("Aptos"),
      body:
        paragraph("Text") +
        `<w:p><w:pPr><w:rPr>${LANGUAGE}<w:kern w:val="0"/>${LIGATURES}</w:rPr></w:pPr></w:p>`,
    });
    const run = { fontFamily: "Aptos", fontSizePt: 12 };
    expect(contentOf(document)).toMatchObject([
      { runs: [{ text: "Text", style: run }], style: { spaceAfterPt: 8, lineHeight: 278 / 240 } },
      { runs: [{ text: "", style: run }] },
    ]);
    expect(leftOutOnImport(document)).toEqual(["typography", "language"]);
    document.blocks.addParagraph([new DocumentTextRun("Added", run)]);
    const edited = await exportDocx(document, { unsupportedContent: "discard" });
    const again = await importDocx(await edited.arrayBuffer());
    expect(contentOf(again)).toEqual(contentOf(document));
    expect(leftOutOnImport(again)).toEqual([]);
  });

  test("only what the text uses is named", async () => {
    const kern = (value: number, size = 24): string =>
      `<w:kern w:val="${value}"/><w:sz w:val="${size}"/>`;
    const heading = style("Heading1", "heading 1", `<w:rPr><w:kern w:val="28"/></w:rPr>`);
    const cases: Array<[string, DocxFixture, string[]]> = [
      ["nothing", { body: paragraph("Text") }, []],
      ["no text", { styles: word365(), theme: theme(), body: "<w:p/>" }, []],
      ["unused style", { styles: NORMAL + heading, body: paragraph("Text") }, []],
      [
        "used style",
        { styles: NORMAL + heading, body: paragraph("Text", `<w:pStyle w:val="Heading1"/>`) },
        ["typography"],
      ],
      ["kerning off", { body: paragraph("Text", "", kern(0)) }, []],
      ["text too small to kern", { body: paragraph("Text", "", kern(28)) }, []],
      ["kerned text", { body: paragraph("Text", "", kern(24)) }, ["typography"]],
      ["ligatures off", { body: paragraph("Text", "", `<w14:ligatures w14:val="none"/>`) }, []],
      ["language", { body: paragraph("Tekst", "", `<w:lang w:val="nb-NO"/>`) }, ["language"]],
    ];
    for (const [name, input, expected] of cases)
      expect([name, await leftOut(input)]).toEqual([name, expected]);
  });

  test("a language alone changes nothing in the document", async () => {
    const body = `${paragraph("Text")}<w:p/><w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
    const plain = await open({ body, styles: NORMAL });
    const tagged = await open({ body, styles: defaults(LANGUAGE) + NORMAL });
    expect(blocksOf(tagged)).toEqual(blocksOf(plain));
  });

  test("East Asian text keeps its characters when only the theme names its font", async () => {
    const text = async (value: string, themeXml: string): Promise<unknown[]> => {
      const document = await open({
        styles: defaults(THEME_FONTS) + NORMAL,
        theme: themeXml,
        body: paragraph(value),
      });
      const [run] = blocksOf(document)[0]?.runs ?? [];
      return [run?.text, run?.style?.fontFamily, leftOutOnImport(document)];
    };
    const left = ["east_asian_fonts"];
    expect(await text("漢字", theme())).toEqual(["漢字", "Calibri", left]);
    expect(await text("Text 漢字", theme("Calibri", "MS Mincho"))).toEqual([
      "Text 漢字",
      "Calibri",
      left,
    ]);
    expect(await text("漢字", theme("Calibri", "MS Mincho"))).toEqual(["漢字", "MS Mincho", []]);
  });

  test("other settings stay refused", async () => {
    for (const properties of [
      `<w:rPr><w:sz w:val="40"/></w:rPr>`,
      `<w:rPr><w:vanish/></w:rPr>`,
      `<w:rPr><w:del w:id="1" w:author="A"/></w:rPr>`,
    ])
      expect([properties, await refusal({ body: paragraph("Text", properties) })]).not.toEqual([
        properties,
        "imported",
      ]);
    for (const run of [
      `<w:ligatures w:val="standard"/>`,
      `<w14:numForm w14:val="oldStyle"/>`,
      `<w:kern w:val="2" w:other="1"/>`,
    ])
      expect([run, await refusal({ body: paragraph("Text", "", run) })]).not.toEqual([
        run,
        "imported",
      ]);
  });
});
