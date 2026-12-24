import { describe, expect, test } from "bun:test";
import { DocxImportError, importDocx } from "../src/document-docx-import";
import { type DocxFixture, asArrayBuffer, docxFixture } from "./docx-package-fixture";

const STYLES_WITH_EFFECTS =
  "http://schemas.microsoft.com/office/2007/relationships/stylesWithEffects";
const THUMBNAIL = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail";
const EFFECTS_XML = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`;

const WORD_NAMESPACES =
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
const COMPAT_URI = "http://schemas.microsoft.com/office/word";
const compatSetting = (name: string, value: string): string =>
  `<w:compatSetting w:name="${name}" w:uri="${COMPAT_URI}" w:val="${value}"/>`;

const WORD_SETTINGS = `<w:zoom w:val="bestFit"/><w:proofState w:spelling="clean" w:grammar="clean"/><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:savePreviewPicture/><w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr><w:compat><w:useFELayout/>${compatSetting("compatibilityMode", "14")}${compatSetting("enableOpenTypeFeatures", "1")}</w:compat><w:rsids><w:rsidRoot w:val="00B47730"/><w:rsid w:val="00034616"/></w:rsids><m:mathPr><m:mathFont m:val="Cambria Math"/><m:dispDef/></m:mathPr><w:themeFontLang w:val="en-US" w:eastAsia="ja-JP"/><w:clrSchemeMapping w:bg1="light1" w:t1="dark1" w:bg2="light2" w:t2="dark2" w:accent1="accent1"/><w:shapeDefaults><o:shapedefaults v:ext="edit" spidmax="1027"/><o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout></w:shapeDefaults><w:decimalSymbol w:val="."/><w:listSeparator w:val=","/><w14:docId w14:val="24062061"/>`;

async function load(input: DocxFixture): Promise<Awaited<ReturnType<typeof importDocx>>> {
  return await importDocx(asArrayBuffer(await docxFixture(input)));
}

async function refusal(input: DocxFixture): Promise<string> {
  try {
    await load(input);
  } catch (error) {
    if (error instanceof DocxImportError) return `${error.code}: ${error.message}`;
    throw error;
  }
  return "imported";
}

describe("package parts Word files ordinarily contain", () => {
  const effects = (relationship = STYLES_WITH_EFFECTS, content = EFFECTS_XML): DocxFixture => ({
    parts: { "word/stylesWithEffects.xml": content },
    overrides: { "/word/stylesWithEffects.xml": "application/vnd.ms-word.stylesWithEffects+xml" },
    documentRelationships: `<Relationship Id="fx" Type="${relationship}" Target="stylesWithEffects.xml"/>`,
  });
  const thumbnail = (
    name = "docProps/thumbnail.jpeg",
    type = "image/jpeg",
    relationship = THUMBNAIL,
  ): DocxFixture => ({
    parts: { [name]: new Uint8Array([0xff, 0xd8, 0xff]) },
    overrides: { [`/${name}`]: type },
    rootRelationships: `<Relationship Id="thumb" Type="${relationship}" Target="${name}"/>`,
  });

  test("keeps the unused effects copy of the styles and the thumbnail as labelled inert parts", async () => {
    const plain = await load({});
    const imported = await load({
      ...effects(),
      ...thumbnail(),
      parts: { ...effects().parts, ...thumbnail().parts },
      overrides: { ...effects().overrides, ...thumbnail().overrides },
    });
    expect(imported.opaqueContent?.parts).toEqual([
      "docProps/thumbnail.jpeg",
      "word/stylesWithEffects.xml",
    ]);
    expect({ ...imported, opaqueContent: undefined }).toEqual({
      ...plain,
      opaqueContent: undefined,
    });
  });

  test("refuses those parts under any other relationship, type, place or syntax", async () => {
    const cases: Record<string, DocxFixture> = {
      effectsRelationship: effects(`${STYLES_WITH_EFFECTS}Other`),
      effectsFromPackage: {
        ...effects(),
        documentRelationships: "",
        rootRelationships: `<Relationship Id="fx" Type="${STYLES_WITH_EFFECTS}" Target="word/stylesWithEffects.xml"/>`,
      },
      effectsTwice: {
        ...effects(),
        documentRelationships: `${effects().documentRelationships}<Relationship Id="fx2" Type="${STYLES_WITH_EFFECTS}" Target="stylesWithEffects.xml"/>`,
      },
      effectsType: {
        ...effects(),
        overrides: { "/word/stylesWithEffects.xml": "application/vnd.ms-word.vbaProject+xml" },
      },
      effectsEntity: effects(
        STYLES_WITH_EFFECTS,
        `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>`,
      ),
      effectsExternal: {
        documentRelationships: `<Relationship Id="fx" Type="${STYLES_WITH_EFFECTS}" Target="https://example.test/x.xml" TargetMode="External"/>`,
      },
      thumbnailType: thumbnail("docProps/thumbnail.jpeg", "image/svg+xml"),
      thumbnailExtension: thumbnail("docProps/thumbnail.png", "image/jpeg"),
      thumbnailVector: thumbnail("docProps/thumbnail.emf", "image/x-emf"),
      thumbnailElsewhere: thumbnail("word/media/thumbnail.jpeg"),
      thumbnailRelationship: thumbnail(
        undefined,
        undefined,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject",
      ),
      thumbnailUnlinked: { ...thumbnail(), rootRelationships: "" },
    };
    for (const [name, input] of Object.entries(cases))
      expect([name, await refusal(input)]).not.toEqual([name, "imported"]);
  });
});

describe("Word document settings", () => {
  const settings = (value: string, namespaces = WORD_NAMESPACES): DocxFixture => ({
    settings: value,
    settingsNamespaces: namespaces,
  });

  test("imports the settings Word writes and gives the same document as without them", async () => {
    const plain = await load({ settings: "" });
    expect(await load(settings(WORD_SETTINGS))).toEqual(plain);
    for (const mode of ["12", "14", "15"])
      expect(
        await load(settings(`<w:compat>${compatSetting("compatibilityMode", mode)}</w:compat>`)),
      ).toEqual(plain);
  });

  test("refuses settings that change the page, link elsewhere or are not known", async () => {
    const refused: Record<string, DocxFixture> = {
      template: settings(`<w:attachedTemplate r:id="rId1"/>`),
      mailMerge: settings(`<w:mailMerge/>`),
      variables: settings(`<w:docVars><w:docVar w:name="a" w:val="b"/></w:docVars>`),
      mirrored: settings(`<w:mirrorMargins/>`),
      protection: settings(`<w:documentProtection w:edit="readOnly" w:enforcement="1"/>`),
      hyphenation: settings(`<w:autoHyphenation/>`),
      spacing: settings(`<w:characterSpacingControl w:val="compressPunctuation"/>`),
      colors: settings(`<w:clrSchemeMapping w:t1="light1"/>`),
      oldMode: settings(`<w:compat>${compatSetting("compatibilityMode", "11")}</w:compat>`),
      compatName: settings(`<w:compat>${compatSetting("other", "1")}</w:compat>`),
      compatFlag: settings(`<w:compat><w:doNotExpandShiftReturn/></w:compat>`),
      text: settings(`<w:zoom w:percent="100">hidden</w:zoom>`),
      child: settings(`<w:zoom w:percent="100"><w:object/></w:zoom>`),
      attribute: settings(`<w:zoom w:percent="100" r:id="rId1"/>`),
      shapeLink: settings(
        `<w:shapeDefaults><o:shapedefaults v:ext="edit" spidmax="1" r:id="rId1"/></w:shapeDefaults>`,
      ),
      shapeContent: settings(`<w:shapeDefaults><v:shape/></w:shapeDefaults>`),
      mathText: settings(`<m:mathPr>hidden</m:mathPr>`),
      wrongNamespace: settings(`<m:mathPr/>`, 'xmlns:m="urn:other"'),
      unboundNamespace: settings(`<w14:docId w14:val="1"/>`, ""),
      reboundNamespace: settings(
        `<m:mathPr><m:mathFont xmlns:m="urn:other" m:val="x"/></m:mathPr>`,
      ),
    };
    for (const [name, input] of Object.entries(refused)) {
      const reason = await refusal(input);
      expect([name, reason.split(":")[0]]).not.toEqual([name, "imported"]);
    }
  });

  test("refuses a custom tab interval only when the text has tabs", async () => {
    const tabbed = `<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>`;
    const wide = `<w:defaultTabStop w:val="1304"/>`;
    expect(await refusal({ settings: wide })).toBe("imported");
    expect(await refusal({ settings: wide, body: tabbed })).toBe(
      "unsupported_feature: Text with tabs and a custom default tab stop is not represented (word/settings.xml)",
    );
    for (const same of ["708", "720"])
      expect(await refusal({ settings: `<w:defaultTabStop w:val="${same}"/>`, body: tabbed })).toBe(
        "imported",
      );
  });

  test("imports one-column sections and refuses real columns", async () => {
    expect(await refusal({ section: `<w:cols w:space="720"/>` })).toBe("imported");
    expect(await refusal({ section: `<w:cols w:num="2" w:space="720"/>` })).toBe(
      "unsupported_feature: Multi-column sections are not represented (word/document.xml)",
    );
    for (const columns of [
      `<w:cols w:sep="1"/>`,
      `<w:cols><w:col w:w="1"/></w:cols>`,
      `<w:cols w:num="0"/>`,
    ])
      expect(await refusal({ section: columns })).not.toBe("imported");
  });
});
