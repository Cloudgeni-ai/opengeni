import JSZip from "jszip";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const WORD_2010 = `xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"`;
const OFFICE_RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WORD_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml";

export type DocxFixture = {
  /** Paragraphs and tables. */
  body?: string;
  /** Children of the final section, after the page size and margins. */
  section?: string;
  settings?: string;
  settingsNamespaces?: string;
  styles?: string;
  numbering?: string;
  theme?: string;
  overrides?: Readonly<Record<string, string>>;
  documentRelationships?: string;
  rootRelationships?: string;
  parts?: Readonly<Record<string, string | Uint8Array>>;
};

/** Builds the smallest package Word would open around the given fragments. */
export async function docxFixture(input: DocxFixture = {}): Promise<Uint8Array> {
  const zip = new JSZip();
  const overrides: Record<string, string> = {
    "/word/document.xml": `${WORD_CONTENT_TYPE}.document.main+xml`,
    ...input.overrides,
  };
  let relationships = input.documentRelationships ?? "";
  const addPart = (name: string, kind: string, contentType: string, content: string): void => {
    zip.file(`word/${name}`, content);
    overrides[`/word/${name}`] = contentType;
    relationships += `<Relationship Id="part-${kind}" Type="${OFFICE_RELATIONSHIPS}/${kind}" Target="${name}"/>`;
  };
  if (input.settings !== undefined)
    addPart(
      "settings.xml",
      "settings",
      `${WORD_CONTENT_TYPE}.settings+xml`,
      `<w:settings xmlns:w="${WORD}" xmlns:r="${OFFICE_RELATIONSHIPS}" ${input.settingsNamespaces ?? ""}>${input.settings}</w:settings>`,
    );
  if (input.styles !== undefined)
    addPart(
      "styles.xml",
      "styles",
      `${WORD_CONTENT_TYPE}.styles+xml`,
      `<w:styles xmlns:w="${WORD}" ${WORD_2010}>${input.styles}</w:styles>`,
    );
  if (input.numbering !== undefined)
    addPart(
      "numbering.xml",
      "numbering",
      `${WORD_CONTENT_TYPE}.numbering+xml`,
      `<w:numbering xmlns:w="${WORD}">${input.numbering}</w:numbering>`,
    );
  if (input.theme !== undefined)
    addPart(
      "theme/theme1.xml",
      "theme",
      "application/vnd.openxmlformats-officedocument.theme+xml",
      input.theme,
    );
  for (const [name, content] of Object.entries(input.parts ?? {})) zip.file(name, content);
  zip.file(
    "word/document.xml",
    `<w:document xmlns:w="${WORD}" ${WORD_2010}><w:body>${input.body ?? "<w:p><w:r><w:t>Text</w:t></w:r></w:p>"}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${input.section ?? ""}</w:sectPr></w:body></w:document>`,
  );
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
      overrides,
    )
      .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
      .join("")}</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="document" Type="${OFFICE_RELATIONSHIPS}/officeDocument" Target="word/document.xml"/>${input.rootRelationships ?? ""}</Relationships>`,
  );
  if (relationships)
    zip.file(
      "word/_rels/document.xml.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`,
    );
  return await zip.generateAsync({ type: "uint8array" });
}

export function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer;
}
