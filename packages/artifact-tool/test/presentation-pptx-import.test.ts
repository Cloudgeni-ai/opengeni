import { describe, expect, test } from "bun:test";

import {
  inflateBoundedZipEntry,
  parseBoundedZip,
  zipCrc32,
  type BoundedZipFailure,
} from "../src/bounded-zip";
import {
  Presentation,
  PresentationFile,
  PresentationFidelityError,
  PresentationSecurityError,
} from "../src/presentation";
import { exportPresentationPptx } from "../src/presentation-pptx";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function bytesOf(presentation: Presentation): Promise<Uint8Array> {
  return new Uint8Array(await (await PresentationFile.exportPptx(presentation)).arrayBuffer());
}

const EMU = 9_525;

function placeAt(left: number, top: number, width: number, height: number): string {
  return (
    `<a:xfrm><a:off x="${left * EMU}" y="${top * EMU}"/>` +
    `<a:ext cx="${width * EMU}" cy="${height * EMU}"/></a:xfrm>`
  );
}

function placeholderShape(name: string, attributes: string, properties = "", body = ""): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="9" name="${name}"/><p:cNvSpPr/>` +
    `<p:nvPr><p:ph ${attributes}/></p:nvPr></p:nvSpPr><p:spPr>${properties}</p:spPr>` +
    `<p:txBody>${body || "<a:bodyPr/><a:p><a:r><a:t>Click to edit</a:t></a:r></a:p>"}</p:txBody></p:sp>`
  );
}

function addToTree(shapes: string): (xml: string) => string {
  return (xml) => xml.replace("</p:spTree>", `${shapes}</p:spTree>`);
}

/** The usual form of a PowerPoint deck: the slide leaves places and sizes to its layout. */
async function placeholderDeck(): Promise<Uint8Array> {
  const deck = Presentation.create();
  deck.slides.add();
  const text = (value: string, runProperties = "") =>
    `<a:bodyPr/><a:lstStyle/><a:p><a:r>${runProperties}<a:t>${value}</a:t></a:r></a:p>`;
  const parts: Record<string, string> = {
    "ppt/slideMasters/slideMaster1.xml":
      placeholderShape(
        "Master title",
        'type="title"',
        placeAt(48, 24, 864, 90),
        '<a:bodyPr anchor="ctr"/><a:p><a:r><a:t>Click to edit</a:t></a:r></a:p>',
      ) + placeholderShape("Master body", 'type="body" idx="1"', placeAt(1, 1, 5, 5)),
    "ppt/slideLayouts/slideLayout1.xml":
      placeholderShape("Layout title", 'type="title"') +
      placeholderShape(
        "Layout left",
        'sz="half" idx="1"',
        placeAt(48, 120, 400, 300),
        '<a:bodyPr/><a:lstStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></a:lstStyle><a:p/>',
      ) +
      placeholderShape(
        "Layout right",
        'sz="half" idx="2"',
        `${placeAt(480, 120, 400, 300)}<a:solidFill><a:srgbClr val="AABBCC"/></a:solidFill>`,
      ),
    "ppt/slides/slide1.xml":
      placeholderShape("Title", 'type="title"', "", text("Hello deck")) +
      placeholderShape("Left", 'idx="1"', "", text("First point")) +
      placeholderShape("Right", 'idx="2"', "", text("Second", '<a:rPr sz="1800" b="1"/>')) +
      placeholderShape("Own place", 'idx="2"', placeAt(10, 20, 30, 40), text("Again")),
  };
  let bytes = await bytesOf(deck);
  for (const [part, shapes] of Object.entries(parts)) {
    bytes = await rewriteZipText(bytes, part, addToTree(shapes));
  }
  return bytes;
}

async function rewriteZipText(
  source: Uint8Array,
  partName: string,
  rewrite: (xml: string) => string,
): Promise<Uint8Array> {
  return await rewriteFixtureZip(
    source,
    new Map([
      [
        partName,
        (bytes: Uint8Array) => new TextEncoder().encode(rewrite(new TextDecoder().decode(bytes))),
      ],
    ]),
  );
}

async function rewriteFixtureZip(
  source: Uint8Array,
  rewrites: ReadonlyMap<string, (bytes: Uint8Array) => Uint8Array>,
  additions: ReadonlyMap<string, Uint8Array> = new Map(),
): Promise<Uint8Array> {
  const fail: BoundedZipFailure = (_kind, message, entryName): never => {
    throw new Error(`${message}${entryName ? `: ${entryName}` : ""}`);
  };
  const directory = parseBoundedZip(
    source,
    {
      entries: 10_000,
      compressedEntryBytes: 64 * 1024 * 1024,
      expandedEntryBytes: 64 * 1024 * 1024,
      expandedBytes: 128 * 1024 * 1024,
      compressionRatio: 1_000,
    },
    fail,
  );
  const files: Array<{ name: string; bytes: Uint8Array; directory: boolean }> = [];
  const found = new Set<string>();
  for (const entry of directory) {
    const bytes = await inflateBoundedZipEntry(source, entry, 64 * 1024 * 1024, fail);
    const rewrite = rewrites.get(entry.name);
    files.push({
      name: entry.name,
      bytes: rewrite ? rewrite(bytes) : bytes,
      directory: entry.directory,
    });
    if (rewrite) found.add(entry.name);
  }
  for (const name of rewrites.keys()) {
    if (!found.has(name)) throw new Error(`Fixture part missing: ${name}`);
  }
  for (const [name, bytes] of additions) files.push({ name, bytes, directory: name.endsWith("/") });
  return storedFixtureZip(files);
}

function storedFixtureZip(
  files: readonly { name: string; bytes: Uint8Array; directory: boolean }[],
): Uint8Array {
  const encoder = new TextEncoder();
  const localRecords: Uint8Array[] = [];
  const centralRecords: Uint8Array[] = [];
  let localOffset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const checksum = zipCrc32(file.bytes);
    const local = new Uint8Array(30 + name.byteLength + file.bytes.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, file.bytes.byteLength, true);
    localView.setUint32(22, file.bytes.byteLength, true);
    localView.setUint16(26, name.byteLength, true);
    local.set(name, 30);
    local.set(file.bytes, 30 + name.byteLength);
    localRecords.push(local);

    const central = new Uint8Array(46 + name.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, file.bytes.byteLength, true);
    centralView.setUint32(24, file.bytes.byteLength, true);
    centralView.setUint16(28, name.byteLength, true);
    centralView.setUint32(38, file.directory ? 0x10 : 0, true);
    centralView.setUint32(42, localOffset, true);
    central.set(name, 46);
    centralRecords.push(central);
    localOffset += local.byteLength;
  }
  const centralSize = centralRecords.reduce((sum, record) => sum + record.byteLength, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, localOffset, true);
  const output = new Uint8Array(localOffset + centralSize + end.byteLength);
  let offset = 0;
  for (const record of [...localRecords, ...centralRecords, end]) {
    output.set(record, offset);
    offset += record.byteLength;
  }
  return output;
}

const FIXTURE_ZIP_LIMITS = {
  entries: 10_000,
  compressedEntryBytes: 64 * 1024 * 1024,
  expandedEntryBytes: 64 * 1024 * 1024,
  expandedBytes: 128 * 1024 * 1024,
  compressionRatio: 1_000,
} as const;

function fixtureZipFailure(
  _kind: Parameters<BoundedZipFailure>[0],
  message: string,
  entryName?: string,
): never {
  throw new Error(`${message}${entryName ? `: ${entryName}` : ""}`);
}

async function fixtureZipPart(source: Uint8Array, partName: string): Promise<Uint8Array> {
  const entry = parseBoundedZip(source, FIXTURE_ZIP_LIMITS, fixtureZipFailure).find(
    (candidate) => candidate.name === partName,
  );
  if (!entry) throw new Error(`Fixture part missing: ${partName}`);
  return await inflateBoundedZipEntry(
    source,
    entry,
    FIXTURE_ZIP_LIMITS.expandedEntryBytes,
    fixtureZipFailure,
  );
}

function declaredSizeBomb(source: Uint8Array, partName: string): Uint8Array {
  const output = source.slice();
  const view = new DataView(output.buffer);
  const decoder = new TextDecoder();
  for (let offset = 0; offset + 46 <= output.byteLength; offset += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) continue;
    const nameLength = view.getUint16(offset + 28, true);
    if (offset + 46 + nameLength > output.byteLength) continue;
    const name = decoder.decode(output.subarray(offset + 46, offset + 46 + nameLength));
    if (name !== partName) continue;
    view.setUint32(offset + 24, 0x7fff_ffff, true);
    return output;
  }
  throw new Error(`Fixture central entry missing: ${partName}`);
}

function mixedPresentation(): Presentation {
  const presentation = Presentation.create({ slideSize: { width: 960, height: 540 } });
  const slide = presentation.slides.add();
  slide.shapes.add({
    geometry: "textbox",
    name: "first-shape",
    text: "Quarterly review",
    textStyle: { fontSize: 32, bold: true, color: "#112233" },
    position: { left: 40, top: 30, width: 380, height: 60 },
  });
  slide.images.add({
    dataUrl: TINY_PNG_DATA_URL,
    name: "second-image",
    alt: "One transparent pixel",
    position: { left: 430, top: 30, width: 80, height: 80 },
  });
  slide.tables.add({
    name: "third-table",
    position: { left: 40, top: 120, width: 360, height: 130 },
    columnWidths: [180, 180],
    rowHeights: [60, 70],
    rows: [
      [{ text: "Merged", colSpan: 2, fill: "#ddeeff" }, null],
      ["North", "South"],
    ],
  });
  slide.charts.add("bar", {
    name: "fourth-chart",
    title: "Revenue",
    position: { left: 430, top: 120, width: 460, height: 300 },
    categories: ["Q1", "Q2"],
    series: [{ name: "ARR", values: [12, 18] }],
    hasLegend: false,
  });
  slide.notes.set("Discuss the regional variance.");
  return presentation;
}

describe("bounded PPTX import and regeneration", () => {
  test("keeps chart axis titles", async () => {
    const presentation = Presentation.create();
    presentation.slides.add().charts.add("bar", {
      name: "arr",
      position: { left: 90, top: 170, width: 700, height: 270 },
      categories: ["Q1", "Q2"],
      series: [{ name: "Revenue", values: [12, 18] }],
      xAxis: { title: "Quarter" },
      yAxis: { title: "R&D <EUR>" },
    });
    const imported = await PresentationFile.importPptx(await bytesOf(presentation));
    const chart = imported.slides.items[0]!.charts.items[0]!;
    expect(chart.xAxis?.title).toBe("Quarter");
    expect(chart.yAxis?.title).toBe("R&D <EUR>");
  });

  test("imports editable geometry, text, images, tables, charts, notes, and canonical z-order", async () => {
    const imported = await PresentationFile.importPptx(await bytesOf(mixedPresentation()));
    const slide = imported.slides.items[0]!;

    expect(imported.slideSize).toEqual({ width: 960, height: 540 });
    expect(imported.masters.items).toHaveLength(1);
    expect(imported.layouts.items).toHaveLength(1);
    expect(slide.layout?.id).toBe(imported.layouts.items[0]?.id);
    expect(
      slide.elements.map((element) =>
        "geometry" in element && "text" in element
          ? "shape"
          : "sourceForPptx" in element
            ? "image"
            : "rows" in element
              ? "table"
              : "series" in element
                ? "chart"
                : "group",
      ),
    ).toEqual(["shape", "image", "table", "chart"]);
    expect(slide.elements.slice(0, 3).map((element) => element.name)).toEqual([
      "first-shape",
      "second-image",
      "third-table",
    ]);
    expect(slide.shapes.items[0]?.text.toString()).toBe("Quarterly review");
    expect(slide.images.items[0]?.alt).toBe("One transparent pixel");
    expect(slide.tables.items[0]?.rows[0]?.[0]?.text.toString()).toBe("Merged");
    expect(slide.tables.items[0]?.rows[0]?.[0]?.colSpan).toBe(2);
    expect(slide.tables.items[0]?.rows[0]?.[1]).toBeNull();
    expect(slide.charts.items[0]?.series.items[0]?.values).toEqual([12, 18]);
    expect(slide.notes.toString()).toBe("Discuss the regional variance.");
  });

  test("returns the exact original package while the editable model is unchanged", async () => {
    const source = await bytesOf(mixedPresentation());
    const imported = await PresentationFile.importPptx(source);
    const exported = new Uint8Array(
      await (await PresentationFile.exportPptx(imported)).arrayBuffer(),
    );

    expect(Array.from(exported)).toEqual(Array.from(source));
    expect(
      Array.from(PresentationFile.lossPreservationEnvelope(imported)?.sourceBytes ?? []),
    ).toEqual(Array.from(source));
    const direct = new Uint8Array(await (await exportPresentationPptx(imported)).arrayBuffer());
    expect(Array.from(direct)).toEqual(Array.from(source));
  });

  test("preserves safe unknown parts and relationships exactly, then requires explicit loss", async () => {
    const source = await bytesOf(mixedPresentation());
    const customPart = "ppt/custom/safe-metadata.bin";
    const withUnknownContentType = await rewriteFixtureZip(
      source,
      new Map([
        [
          "[Content_Types].xml",
          (bytes: Uint8Array) =>
            new TextEncoder().encode(
              new TextDecoder()
                .decode(bytes)
                .replace(
                  "</Types>",
                  `<Override PartName="/${customPart}" ContentType="application/vnd.example.safe-metadata"/></Types>`,
                ),
            ),
        ],
        [
          "ppt/slides/_rels/slide1.xml.rels",
          (bytes: Uint8Array) =>
            new TextEncoder().encode(
              new TextDecoder()
                .decode(bytes)
                .replace(
                  "</Relationships>",
                  '<Relationship Id="rIdSafeMetadata" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vendorMetadata" Target="../custom/safe-metadata.bin"/></Relationships>',
                ),
            ),
        ],
      ]),
      new Map([[customPart, new TextEncoder().encode("opaque but inert")]]),
    );
    const imported = await PresentationFile.importPptx(withUnknownContentType);
    expect(PresentationFile.lossPreservationEnvelope(imported)?.unsupportedParts).toContain(
      customPart,
    );
    const unchanged = new Uint8Array(
      await (await PresentationFile.exportPptx(imported)).arrayBuffer(),
    );
    expect(Array.from(unchanged)).toEqual(Array.from(withUnknownContentType));

    imported.slides.items[0]!.shapes.items[0]!.text.set("Edited");
    await expect(PresentationFile.exportPptx(imported)).rejects.toBeInstanceOf(
      PresentationFidelityError,
    );
    const discarded = await PresentationFile.exportPptx(imported, {
      unsupportedContent: "discard",
    });
    const reimported = await PresentationFile.importPptx(
      new Uint8Array(await discarded.arrayBuffer()),
    );
    expect(reimported.slides.items[0]?.shapes.items[0]?.text.toString()).toBe("Edited");
    expect(PresentationFile.lossPreservationEnvelope(reimported)?.unsupportedParts).not.toContain(
      customPart,
    );
  });

  test("opens decks with the thumbnail and extra parts PowerPoint saves", async () => {
    const thumbnail = '<Default Extension="jpeg" ContentType="image/jpeg"/>';
    const addRelationship = (type: string, target: string) => (bytes: Uint8Array) =>
      new TextEncoder().encode(
        new TextDecoder()
          .decode(bytes)
          .replace(
            "</Relationships>",
            `<Relationship Id="rIdExtra" Type="${type}" Target="${target}"/></Relationships>`,
          ),
      );
    const source = await rewriteFixtureZip(
      await bytesOf(mixedPresentation()),
      new Map([
        [
          "[Content_Types].xml",
          (bytes: Uint8Array) => {
            const xml = new TextDecoder().decode(bytes);
            return new TextEncoder().encode(
              xml.includes('Extension="jpeg"')
                ? xml
                : xml.replace("<Default ", `${thumbnail}<Default `),
            );
          },
        ],
        [
          "_rels/.rels",
          addRelationship(
            "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail",
            "docProps/thumbnail.jpeg",
          ),
        ],
        [
          "ppt/_rels/presentation.xml.rels",
          addRelationship(
            "http://schemas.microsoft.com/office/2015/10/relationships/revisionInfo",
            "revisionInfo.xml",
          ),
        ],
      ]),
      new Map([
        ["docProps/thumbnail.jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
        [
          "ppt/revisionInfo.xml",
          new TextEncoder().encode(
            '<p1510:revInfo xmlns:p1510="http://schemas.microsoft.com/office/powerpoint/2015/10/main"/>',
          ),
        ],
      ]),
    );
    const imported = await PresentationFile.importPptx(source);
    expect(imported.slides.items.length).toBeGreaterThan(0);
    const unsupported = PresentationFile.lossPreservationEnvelope(imported)?.unsupportedParts;
    expect(unsupported).toContain("ppt/revisionInfo.xml");
    expect(unsupported).not.toContain("docProps/thumbnail.jpeg");
  });

  test("opens slides with horizontal and vertical lines", async () => {
    const deck = Presentation.create();
    const slide = deck.slides.add();
    for (const name of ["Horizontal", "Vertical"]) {
      slide.shapes.add({
        geometry: "line",
        name,
        position: { left: 40, top: 30, width: 200, height: 100 },
      });
    }
    let index = 0;
    const source = await rewriteZipText(await bytesOf(deck), "ppt/slides/slide1.xml", (xml) =>
      xml.replace(/<a:ext cx="1905000" cy="952500"\/>/g, () =>
        index++ === 0 ? '<a:ext cx="1905000" cy="0"/>' : '<a:ext cx="0" cy="952500"/>',
      ),
    );
    expect(index).toBe(2);
    const imported = await PresentationFile.importPptx(source);
    const [horizontal, vertical] = imported.slides.items[0]!.shapes.items;
    expect(horizontal!.position).toMatchObject({ left: 40, top: 30, width: 200 });
    expect(horizontal!.position.height).toBeCloseTo(0, 3);
    expect(vertical!.position).toMatchObject({ left: 40, top: 30, height: 100 });
    expect(vertical!.position.width).toBeCloseTo(0, 3);

    const negative = await rewriteZipText(source, "ppt/slides/slide1.xml", (xml) =>
      xml.replace('cx="1905000" cy="0"/>', 'cx="1905000" cy="-1"/>'),
    );
    await expect(PresentationFile.importPptx(negative)).rejects.toMatchObject({
      code: "invalid-package",
    });
  });

  test("places and styles slide placeholders from their layout and master", async () => {
    const source = await placeholderDeck();
    const imported = await PresentationFile.importPptx(source);
    const slide = imported.slides.items[0]!;
    const shape = (name: string) => slide.shapes.items.find((item) => item.name === name)!;

    expect(shape("Title").text.toString()).toBe("Hello deck");
    // The layout doesn't place the title, so its master does.
    expect(shape("Title").position).toEqual({ left: 48, top: 24, width: 864, height: 90 });
    expect(shape("Title").text.style).toMatchObject({
      fontSize: 4400 / 75,
      alignment: "center",
      verticalAlignment: "middle",
    });
    expect(shape("Title").fill).toBe("none");

    // Two content placeholders of one layout differ only by index.
    expect(shape("Left").position).toEqual({ left: 48, top: 120, width: 400, height: 300 });
    expect(shape("Left").placeholder).toEqual({ type: "obj", index: 1 });
    expect(shape("Left").text.style).toMatchObject({ fontSize: 2800 / 75, alignment: "left" });
    expect(shape("Right").position).toEqual({ left: 480, top: 120, width: 400, height: 300 });
    expect(shape("Right").fill).toBe("#aabbcc");
    // What the slide sets itself wins.
    expect(shape("Right").text.style).toMatchObject({ fontSize: 24, bold: true });
    expect(shape("Own place").position).toEqual({ left: 10, top: 20, width: 30, height: 40 });

    // The editor shows one placeholder per type and index, so a repeated one
    // stays on the slide as an ordinary shape.
    expect(shape("Own place").placeholder).toBeUndefined();
    expect(shape("Own place").text.toString()).toBe("Again");

    // An unedited deck still exports as the original bytes.
    expect(await bytesOf(imported)).toEqual(source);
  });

  test("reads a barely visible picture crop and names a larger one", async () => {
    const deck = Presentation.create();
    deck.slides.add().images.add({
      dataUrl: TINY_PNG_DATA_URL,
      name: "Photo",
      alt: "Photo",
      position: { left: 1, top: 2, width: 3, height: 4 },
    });
    const source = await bytesOf(deck);
    const cropped = async (attributes: string) =>
      await rewriteZipText(source, "ppt/slides/slide1.xml", (xml) => {
        const rewritten = xml
          .replace(/<a:srcRect[^>]*\/>|<a:srcRect[\s\S]*?<\/a:srcRect>/g, "")
          .replace("<a:stretch", `<a:srcRect ${attributes}/><a:stretch`);
        expect(rewritten).not.toBe(xml);
        return rewritten;
      });
    const cropOf = async (attributes: string) =>
      (await PresentationFile.importPptx(await cropped(attributes))).slides.items[0]!.images
        .items[0]!.crop;

    expect(await cropOf('l="0" t="0" r="0" b="0"')).toEqual({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
    });
    expect(await cropOf('l="500" b="1000"')).toEqual({
      left: 0.005,
      top: 0,
      right: 0,
      bottom: 0.01,
    });
    await expect(cropOf('t="12500"')).rejects.toMatchObject({
      name: "PresentationSecurityError",
      message: expect.stringContaining("Cropped pictures are not supported"),
    });
  });

  test("places a picture that takes its position from the layout", async () => {
    const deck = Presentation.create();
    deck.slides.add().images.add({
      dataUrl: TINY_PNG_DATA_URL,
      name: "Photo",
      alt: "Photo",
      position: { left: 1, top: 2, width: 3, height: 4 },
    });
    const withPicture = await rewriteZipText(
      await bytesOf(deck),
      "ppt/slides/slide1.xml",
      (xml) => {
        const rewritten = xml.replace(
          /(<p:nvPicPr>[\s\S]*?)<p:nvPr><\/p:nvPr>([\s\S]*?<p:spPr>)\s*<a:xfrm>[\s\S]*?<\/a:xfrm>/,
          '$1<p:nvPr><p:ph type="pic" idx="2"/></p:nvPr>$2',
        );
        expect(rewritten).not.toBe(xml);
        return rewritten;
      },
    );
    await expect(PresentationFile.importPptx(withPicture)).rejects.toMatchObject({
      code: "invalid-package",
    });
    const placed = await rewriteZipText(
      withPicture,
      "ppt/slideLayouts/slideLayout1.xml",
      addToTree(placeholderShape("Picture", 'type="pic" idx="2"', placeAt(100, 110, 120, 130))),
    );
    const imported = await PresentationFile.importPptx(placed);
    expect(imported.slides.items[0]!.images.items[0]!.position).toEqual({
      left: 100,
      top: 110,
      width: 120,
      height: 130,
    });
  });

  test("keeps source-preservation state internal and immutable to callers", async () => {
    const imported = await PresentationFile.importPptx(await bytesOf(mixedPresentation()));
    const envelope = PresentationFile.lossPreservationEnvelope(imported)!;
    envelope.sourceBytes[0] = envelope.sourceBytes[0]! ^ 0xff;
    (envelope.unsupportedParts as string[]).length = 0;
    (imported as unknown as { pptxProvenance?: unknown }).pptxProvenance = envelope;

    const exported = new Uint8Array(
      await (await PresentationFile.exportPptx(imported)).arrayBuffer(),
    );
    const original = PresentationFile.lossPreservationEnvelope(imported)!.sourceBytes;
    expect(Array.from(exported)).toEqual(Array.from(original));
    expect(original[0]).toBe(0x50);
  });

  test("regenerates a simple edited deck and preserves the semantic edit", async () => {
    const source = Presentation.create({ slideSize: { width: 800, height: 450 } });
    source.slides.add().shapes.add({
      geometry: "textbox",
      name: "editable",
      text: "Before",
      position: { left: 30, top: 30, width: 300, height: 60 },
    });
    const imported = await PresentationFile.importPptx(await bytesOf(source));
    imported.slides.items[0]!.shapes.items[0]!.text.set("After");

    const regenerated = await PresentationFile.exportPptx(imported);
    const reimported = await PresentationFile.importPptx(
      new Uint8Array(await regenerated.arrayBuffer()),
    );
    expect(reimported.slides.items[0]?.shapes.items[0]?.text.toString()).toBe("After");

    reimported.slides.items[0]!.shapes.items[0]!.text.set("After again");
    const second = await PresentationFile.exportPptx(reimported);
    const repeated = await PresentationFile.importPptx(new Uint8Array(await second.arrayBuffer()));
    expect(repeated.slides.items[0]?.shapes.items[0]?.text.toString()).toBe("After again");
  });

  test("authors deterministic bytes for the same model", async () => {
    const presentation = mixedPresentation();
    expect(Array.from(await bytesOf(presentation))).toEqual(
      Array.from(await bytesOf(presentation)),
    );
  });

  test("round-trips shared-X scatter charts and rejects silent per-series X loss", async () => {
    const shared = Presentation.create();
    shared.slides.add().charts.add("scatter", {
      series: [
        { name: "A", xValues: [1, 2, 3], values: [4, 5, 6] },
        { name: "B", xValues: [1, 2, 3], values: [7, 8, 9] },
      ],
    });
    const imported = await PresentationFile.importPptx(await bytesOf(shared));
    expect(imported.slides.items[0]?.charts.items[0]?.series.items).toMatchObject([
      { name: "A", xValues: [1, 2, 3], values: [4, 5, 6] },
      { name: "B", xValues: [1, 2, 3], values: [7, 8, 9] },
    ]);

    const incompatible = Presentation.create();
    incompatible.slides.add().charts.add("scatter", {
      series: [
        { name: "A", xValues: [1, 2], values: [3, 4] },
        { name: "B", xValues: [10, 20], values: [30, 40] },
      ],
    });
    await expect(PresentationFile.exportPptx(incompatible)).rejects.toBeInstanceOf(
      PresentationFidelityError,
    );
  });

  test("rejects unsafe XML and encoded external relationships without network access", async () => {
    const source = await bytesOf(mixedPresentation());
    const withDoctype = await rewriteZipText(source, "ppt/presentation.xml", (xml) =>
      xml.replace(
        /<\?xml[^>]*>/,
        '$&<!DOCTYPE p:presentation [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
      ),
    );
    await expect(PresentationFile.importPptx(withDoctype)).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "unsafe-xml",
    });

    const withExternalRelationship = await rewriteZipText(
      source,
      "ppt/slides/_rels/slide1.xml.rels",
      (xml) =>
        xml.replace(
          "</Relationships>",
          '<Relationship Id="rIdExternal" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://attacker.invalid/pixel.png" TargetMode="Ext&#101;rnal"/></Relationships>',
        ),
    );
    let fetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("network access attempted");
    }) as unknown as typeof fetch;
    try {
      await expect(PresentationFile.importPptx(withExternalRelationship)).rejects.toMatchObject({
        name: "PresentationSecurityError",
        code: "external-relationship",
      });
      expect(fetches).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects active package entries and caller attempts to expand safety ceilings", async () => {
    const source = await bytesOf(mixedPresentation());
    const active = await rewriteFixtureZip(
      source,
      new Map(),
      new Map([["ppt/vbaProject.bin", new Uint8Array([1, 2, 3])]]),
    );
    await expect(PresentationFile.importPptx(active)).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "active-content",
    });

    await expect(
      PresentationFile.importPptx(source, { limits: { compressedBytes: 128 * 1024 * 1024 + 1 } }),
    ).rejects.toBeInstanceOf(PresentationSecurityError);
  });

  test("rejects corrupt payloads, declared-size bombs, and nested workbook formulas", async () => {
    const source = await bytesOf(mixedPresentation());
    const directory = parseBoundedZip(source, FIXTURE_ZIP_LIMITS, fixtureZipFailure);
    const slideEntry = directory.find((entry) => entry.name === "ppt/slides/slide1.xml")!;
    const corrupt = source.slice();
    corrupt[slideEntry.dataStart] = corrupt[slideEntry.dataStart]! ^ 0xff;
    await expect(PresentationFile.importPptx(corrupt)).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "invalid-package",
    });

    await expect(
      PresentationFile.importPptx(declaredSizeBomb(source, "ppt/slides/slide1.xml")),
    ).rejects.toMatchObject({ name: "PresentationSecurityError", code: "limit-exceeded" });

    const embedding = directory.find((entry) =>
      /^ppt\/embeddings\/[^/]+\.xlsx$/i.test(entry.name),
    )!;
    const nested = await fixtureZipPart(source, embedding.name);
    const formulaWorkbook = await rewriteFixtureZip(
      nested,
      new Map(),
      new Map([
        [
          "xl/worksheets/opengeni-formula-probe.xml",
          new TextEncoder().encode(
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c><f>WEBSERVICE(&quot;https://attacker.invalid&quot;)</f></c></row></sheetData></worksheet>',
          ),
        ],
      ]),
    );
    const withFormula = await rewriteFixtureZip(
      source,
      new Map([[embedding.name, () => formulaWorkbook]]),
    );
    await expect(PresentationFile.importPptx(withFormula)).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "active-content",
    });
  });

  test("counts chart text and empty lines toward the text limit", async () => {
    const chart = Presentation.create();
    chart.slides.add().charts.add("bar", {
      name: "c",
      title: "T".repeat(50),
      position: { left: 90, top: 170, width: 700, height: 270 },
      categories: ["Q".repeat(50), ""],
      series: [{ name: "S".repeat(50), values: [12, 18] }],
    });
    const text = Presentation.create();
    text.slides.add().shapes.add({
      geometry: "textbox",
      name: "t",
      text: "x",
      position: { left: 40, top: 30, width: 380, height: 60 },
    });
    const lines = (added: string, before: string) =>
      bytesOf(text).then((source) =>
        rewriteZipText(source, "ppt/slides/slide1.xml", (xml) => {
          expect(xml).toContain(before);
          return xml.replace(before, added.repeat(120) + before);
        }),
      );
    for (const source of [
      await bytesOf(chart),
      await lines("<a:p/>", "</p:txBody>"),
      await lines("<a:br/>", "</a:p>"),
    ]) {
      await expect(
        PresentationFile.importPptx(source, { limits: { textCharacters: 100 } }),
      ).rejects.toMatchObject({ name: "PresentationSecurityError", code: "limit-exceeded" });
      const imported = await PresentationFile.importPptx(source, {
        limits: { textCharacters: 400 },
      });
      expect(imported.slides.items).toHaveLength(1);
    }
  });

  test("counts content shared by several slides for each slide that shows it", async () => {
    const deck = Presentation.create();
    for (let slide = 1; slide <= 20; slide += 1) deck.slides.add().notes.set(`Note ${slide}`);
    const separate = await rewriteZipText(
      await bytesOf(deck),
      "ppt/notesSlides/notesSlide1.xml",
      (xml) => {
        expect(xml).toContain("</a:p>");
        return xml.replace("</a:p>", `${"<a:r/>".repeat(1_000)}</a:p>`);
      },
    );
    let shared = separate;
    for (let slide = 2; slide <= 20; slide += 1) {
      shared = await rewriteZipText(shared, `ppt/slides/_rels/slide${slide}.xml.rels`, (xml) => {
        expect(xml).toContain(`notesSlide${slide}.xml`);
        return xml.replace(`notesSlide${slide}.xml`, "notesSlide1.xml");
      });
    }
    const limits = { xmlNodes: 15_000 };

    const imported = await PresentationFile.importPptx(separate, { limits });
    expect(imported.slides.items).toHaveLength(20);
    await expect(PresentationFile.importPptx(shared, { limits })).rejects.toMatchObject({
      code: "limit-exceeded",
      message: expect.stringContaining("XML node limit"),
    });
    const unlimited = await PresentationFile.importPptx(shared);
    expect(unlimited.slides.items[19]!.notes.toString()).toBe("Note 1");
  });

  test("imports a slide master once when the presentation lists it twice", async () => {
    const deck = Presentation.create();
    deck.slides.add();
    const source = await bytesOf(deck);
    const masters = (await PresentationFile.importPptx(source)).masters.items.length;
    const repeated = await rewriteZipText(source, "ppt/presentation.xml", (xml) => {
      const master = /<p:sldMasterId [^>]*>/.exec(xml)![0];
      return xml.replace(master, master + master);
    });
    const imported = await PresentationFile.importPptx(repeated);
    expect(imported.masters.items).toHaveLength(masters);
    expect(imported.slides.items).toHaveLength(1);
  });

  test("limits the number of chart series", async () => {
    const deck = Presentation.create();
    deck.slides.add().charts.add("bar", {
      name: "c",
      position: { left: 90, top: 170, width: 700, height: 270 },
      categories: ["Q1"],
      series: [{ name: "S", values: [12] }],
    });
    const source = await rewriteZipText(await bytesOf(deck), "ppt/charts/chart1.xml", (xml) => {
      expect(xml).toContain("<c:ser>");
      return xml.replace("<c:ser>", `${"<c:ser/>".repeat(100_000)}<c:ser>`);
    });
    await expect(PresentationFile.importPptx(source)).rejects.toMatchObject({
      code: "limit-exceeded",
      message: expect.stringContaining("chart series limit"),
    });
  });

  test("rejects table grids beyond the model caps before allocating occupancy", async () => {
    const source = await bytesOf(mixedPresentation());
    // Replace the table with an empty grid of the declared size: a few hundred KB of XML at
    // most, which the importer must reject from the declared counts alone.
    const withGrid = (rows: number, columns: number) =>
      rewriteZipText(source, "ppt/slides/slide1.xml", (xml) => {
        const start = xml.indexOf("<a:tblGrid>");
        const end = xml.indexOf("</a:tbl>");
        expect(start).toBeGreaterThan(0);
        expect(end).toBeGreaterThan(start);
        return (
          xml.slice(0, start) +
          `<a:tblGrid>${'<a:gridCol w="9525"/>'.repeat(columns)}</a:tblGrid>` +
          '<a:tr h="9525"/>'.repeat(rows) +
          xml.slice(end)
        );
      });

    for (const [rows, columns] of [
      [10_001, 1],
      [1, 1_025],
      // Within each cap, but the grid needs more <a:tc> slots than the XML node budget allows.
      [2_000, 1_024],
    ] as const) {
      await expect(
        PresentationFile.importPptx(await withGrid(rows, columns)),
      ).rejects.toMatchObject({
        name: "PresentationSecurityError",
        code: "limit-exceeded",
        entryName: "ppt/slides/slide1.xml",
      });
    }
    // A grid inside the caps still reaches the ordinary structural checks.
    await expect(PresentationFile.importPptx(await withGrid(2, 2))).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "invalid-package",
    });
  });

  test("rejects namespace-spoofed package roots", async () => {
    const source = await bytesOf(mixedPresentation());
    const spoofed = await rewriteZipText(source, "ppt/presentation.xml", (xml) =>
      xml.replace(
        "http://schemas.openxmlformats.org/presentationml/2006/main",
        "https://attacker.invalid/fake-presentationml",
      ),
    );
    await expect(PresentationFile.importPptx(spoofed)).rejects.toMatchObject({
      name: "PresentationSecurityError",
      code: "unsafe-xml",
    });
  });
});
