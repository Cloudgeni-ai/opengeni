import { createHash } from "node:crypto";

import {
  DOCUMENT_ARTIFACT_QUERY_MAX_ITEMS,
  DOCUMENT_ARTIFACT_QUERY_MAX_TABLE_CELLS,
  DOCUMENT_ARTIFACT_QUERY_MAX_TEXT_UTF16,
  decodeDocumentArtifactQueryResponse,
  encodeDocumentArtifactQuery,
  type DocumentArtifactPageGeometryProjection,
  type DocumentArtifactParagraphStyle,
  type DocumentArtifactProjection,
  type DocumentArtifactProjectionItem,
  type DocumentArtifactQuery,
  type DocumentArtifactTableStyle,
  type DocumentArtifactTextRun,
} from "@opengeni/contracts/editable-artifacts";

import {
  Document,
  type DocumentPageGeometry,
  type DocumentParagraphStyle,
  type DocumentTableStyle,
  type SerializedDocument,
  type SerializedDocumentSection,
  type SerializedParagraph,
  type SerializedStory,
  type SerializedTable,
  type SerializedTextRun,
} from "./document";
import { exportDocx, importDocx } from "./document-docx-codec";
import { NativeDocumentSession } from "./native";
import type { ArtifactKernelRuntime } from "./runtime";

/**
 * Native document -> DOCX export for durable materialization. The native
 * snapshot is projected through bounded queries into the reference document
 * model, written by the same DOCX codec the documents Skill uses, then read
 * back. The semantic hash is id-free so the export and an independent reimport
 * of the produced file hash alike exactly when no content was lost.
 */

export class DocumentMaterializationError extends Error {
  constructor(
    readonly code: "unsupported_semantics" | "snapshot_open" | "state_mismatch",
    message = code,
  ) {
    super(message);
    this.name = "DocumentMaterializationError";
  }
}

const QUERY_LIMITS = Object.freeze({
  maxItems: DOCUMENT_ARTIFACT_QUERY_MAX_ITEMS,
  maxTextUtf16: DOCUMENT_ARTIFACT_QUERY_MAX_TEXT_UTF16,
  maxTableCells: DOCUMENT_ARTIFACT_QUERY_MAX_TABLE_CELLS,
});
/** Bounds the total projected work so a hostile snapshot cannot loop forever. */
const MAX_QUERY_PAGES = 100_000;
const STORY_VARIANTS = ["default", "first", "even"] as const;
const DEFAULT_HEADER_PT = 36;
const DEFAULT_FOOTER_PT = 36;
const DEFAULT_GUTTER_PT = 0;

export type ProjectedDocument = Readonly<{
  document: Document;
  semanticHash: string;
}>;

export function projectNativeDocument(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  expectedStateHash: string,
): ProjectedDocument {
  let session: NativeDocumentSession;
  try {
    session = NativeDocumentSession.open(runtime, source);
  } catch {
    throw new DocumentMaterializationError("snapshot_open");
  }
  try {
    if (session.stateHash() !== expectedStateHash) {
      throw new DocumentMaterializationError("state_mismatch");
    }
    const serialized = serializeNativeDocument(session);
    let document: Document;
    try {
      document = Document.fromJSON(serialized);
    } catch {
      throw new DocumentMaterializationError("unsupported_semantics");
    }
    return Object.freeze({ document, semanticHash: documentSemanticHash(document) });
  } finally {
    session.dispose();
  }
}

export async function exportProjectedDocumentDocx(
  projected: ProjectedDocument,
): Promise<Uint8Array> {
  const blob = await exportDocx(projected.document, { fileName: "document.docx" });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Semantic hash of a DOCX file as the document codec reads it back. */
export async function docxSemanticHash(bytes: Uint8Array): Promise<string> {
  const owned = bytes.slice();
  const document = await importDocx(owned.buffer as ArrayBuffer);
  return documentSemanticHash(document);
}

function serializeNativeDocument(session: NativeDocumentSession): SerializedDocument {
  const pages = { count: 0 };
  const query = (request: DocumentArtifactQuery): DocumentArtifactProjection => {
    pages.count += 1;
    if (pages.count > MAX_QUERY_PAGES) throw unsupported();
    return decodeDocumentArtifactQueryResponse(session.query(encodeDocumentArtifactQuery(request)));
  };
  const summaryItem = query({ kind: "summary" }).items[0];
  if (summaryItem?.kind !== "summary") throw unsupported();
  const namespace = summaryItem.idNamespace.toString(16).padStart(16, "0");
  const ids = new DocumentIdAllocator(namespace);

  const body = readAll((startBlock) => query({ kind: "body", startBlock, limits: QUERY_LIMITS }));
  const sectionItems = readAll((startSection) =>
    query({ kind: "sections", startSection, limits: QUERY_LIMITS }),
  );
  if (sectionItems.length !== summaryItem.sectionCount || sectionItems.length === 0) {
    throw unsupported();
  }
  const review = readAll((startItem) => query({ kind: "review", startItem, limits: QUERY_LIMITS }));

  const blocks = body.map((item) => {
    if (item.kind === "paragraph") return paragraph(item, ids);
    if (item.kind === "table") return table(item, ids);
    if (item.kind === "page-break")
      return { kind: "pageBreak" as const, id: ids.next("pb", item.id) };
    throw unsupported();
  });

  const sections: SerializedDocumentSection[] = sectionItems.map((section) => {
    if (section.kind !== "section") throw unsupported();
    const sectionId = ids.next("sec", section.id);
    const story = (storyKind: "header" | "footer", index: number): SerializedStory => {
      const variant = STORY_VARIANTS[index]!;
      const expected = (
        storyKind === "header" ? section.headerBlockCounts : section.footerBlockCounts
      )[index];
      const storyId = ids.next(storyKind === "header" ? "hdr" : "ftr");
      const items =
        expected === 0
          ? []
          : readAll((startBlock) =>
              query({
                kind: "story",
                sectionId: section.id,
                storyKind,
                variant,
                startBlock,
                limits: QUERY_LIMITS,
              }),
            );
      if (items.length !== expected) throw unsupported();
      return {
        id: storyId,
        blocks: items.map((item) => {
          if (item.kind === "paragraph") return paragraph(item, ids);
          if (item.kind === "table") return table(item, ids);
          throw unsupported();
        }),
      };
    };
    return {
      id: sectionId,
      startBlockIndex: section.startBlockIndex,
      // Always explicit: the reference model derives a missing setting from the
      // stories, which would switch a disabled first-page header back on.
      titlePage: section.titlePage,
      page: pageGeometry(section.page),
      headers: { default: story("header", 0), first: story("header", 1), even: story("header", 2) },
      footers: { default: story("footer", 0), first: story("footer", 1), even: story("footer", 2) },
    };
  });

  // The summary counts body and header/footer blocks together.
  const storyBlocks = sections.reduce(
    (total, section) =>
      total +
      STORY_VARIANTS.reduce(
        (sum, variant) =>
          sum + section.headers[variant].blocks.length + section.footers[variant].blocks.length,
        0,
      ),
    0,
  );
  if (blocks.length + storyBlocks !== summaryItem.blockCount) throw unsupported();

  const comments: SerializedDocument["comments"] = [];
  const changes: SerializedDocument["changes"] = [];
  for (const item of review) {
    if (item.kind === "comment") {
      comments.push({
        id: ids.next("dc", item.id),
        blockId: ids.resolve(item.paragraphId),
        start: item.range.start,
        end: item.range.end,
        resolved: item.resolved,
        replies: item.replies.map((reply) => ({ ...reply })),
      });
    } else if (item.kind === "tracked-change") {
      changes.push({
        id: ids.next("chg", item.id),
        blockId: ids.resolve(item.paragraphId),
        kind: item.changeKind,
        start: item.range.start,
        end: item.range.end,
        author: item.author,
        createdAt: item.createdAt,
      });
    } else {
      throw unsupported();
    }
  }
  if (
    comments.length !== summaryItem.commentCount ||
    changes.length !== summaryItem.trackedChangeCount
  ) {
    throw unsupported();
  }

  return {
    version: 1,
    idNamespace: namespace,
    nextId: ids.nextCounter,
    revision: Number(
      summaryItem.revision > BigInt(Number.MAX_SAFE_INTEGER) ? 0n : summaryItem.revision,
    ),
    evenAndOddHeaders: summaryItem.evenAndOddHeaders,
    trackRevisions: summaryItem.trackRevisions,
    page: pageGeometry(summaryItem.page),
    blocks,
    sections,
    comments,
    changes,
  };
}

function readAll(
  page: (cursor: number) => DocumentArtifactProjection,
): DocumentArtifactProjectionItem[] {
  const items: DocumentArtifactProjectionItem[] = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const response = page(cursor);
    items.push(...response.items);
    if (response.nextCursor !== null && response.nextCursor <= cursor) throw unsupported();
    if (response.nextCursor !== null && response.items.length === 0) throw unsupported();
    cursor = response.nextCursor;
  }
  return items;
}

function paragraph(
  item: Extract<DocumentArtifactProjectionItem, { kind: "paragraph" }>,
  ids: DocumentIdAllocator,
): SerializedParagraph {
  return {
    kind: "paragraph",
    id: ids.next("p", item.id),
    runs: item.runs.map(textRun),
    style: paragraphStyle(item.style),
  };
}

function table(
  item: Extract<DocumentArtifactProjectionItem, { kind: "table" }>,
  ids: DocumentIdAllocator,
): SerializedTable {
  return {
    kind: "table",
    id: ids.next("dt", item.id),
    rows: item.rows.map((row) => row.map((cell) => cell.map(textRun))),
    style: tableStyle(item.style),
  };
}

function textRun(run: DocumentArtifactTextRun): SerializedTextRun {
  return { text: run.text, style: { ...run.style } };
}

function paragraphStyle(style: DocumentArtifactParagraphStyle): DocumentParagraphStyle {
  const { list, headingLevel, ...rest } = style;
  return {
    ...rest,
    ...(headingLevel !== undefined
      ? { headingLevel: headingLevel as NonNullable<DocumentParagraphStyle["headingLevel"]> }
      : {}),
    ...(list
      ? {
          list: {
            kind: list.kind,
            ...(list.level !== null ? { level: list.level } : {}),
            ...(list.instanceId !== null ? { instanceId: list.instanceId } : {}),
          },
        }
      : {}),
  };
}

function tableStyle(style: DocumentArtifactTableStyle): DocumentTableStyle {
  return {
    ...style,
    ...(style.columnWidthsPt ? { columnWidthsPt: [...style.columnWidthsPt] } : {}),
  };
}

function pageGeometry(page: DocumentArtifactPageGeometryProjection): DocumentPageGeometry {
  const header = points(page.headerMillipoints);
  const footer = points(page.footerMillipoints);
  const gutter = points(page.gutterMillipoints);
  return {
    widthPt: points(page.widthMillipoints),
    heightPt: points(page.heightMillipoints),
    marginTopPt: points(page.marginTopMillipoints),
    marginRightPt: points(page.marginRightMillipoints),
    marginBottomPt: points(page.marginBottomMillipoints),
    marginLeftPt: points(page.marginLeftMillipoints),
    ...(header !== DEFAULT_HEADER_PT ? { headerPt: header } : {}),
    ...(footer !== DEFAULT_FOOTER_PT ? { footerPt: footer } : {}),
    ...(gutter !== DEFAULT_GUTTER_PT ? { gutterPt: gutter } : {}),
  };
}

function points(millipoints: bigint): number {
  if (millipoints < 0n || millipoints > BigInt(Number.MAX_SAFE_INTEGER)) throw unsupported();
  return Number(millipoints) / 1000;
}

/**
 * Native ids carry per-replica namespaces; the reference model requires one.
 * Ids are reassigned deterministically in projection order and review anchors
 * are remapped through the same table.
 */
class DocumentIdAllocator {
  readonly #byNative = new Map<string, string>();
  #counter = 1;

  constructor(readonly namespace: string) {}

  get nextCounter(): number {
    return this.#counter;
  }

  next(prefix: string, nativeId?: string): string {
    const id = `${prefix}/${this.namespace}${this.#counter.toString(16).padStart(16, "0")}`;
    this.#counter += 1;
    if (nativeId !== undefined) {
      if (this.#byNative.has(nativeId)) throw unsupported();
      this.#byNative.set(nativeId, id);
    }
    return id;
  }

  resolve(nativeId: string): string {
    const id = this.#byNative.get(nativeId);
    if (id === undefined) throw unsupported();
    return id;
  }
}

/**
 * Id-free content semantics: block structure and text, headings, list kinds
 * and levels, tables, page breaks, sections with page geometry, header and
 * footer stories, comments and tracked changes anchored by location. Run
 * styling is left to the codec: its readers resolve inherited styles into
 * explicit run properties, so styled-run equality is not a stable identity.
 */
export function documentSemanticHash(document: Document): string {
  const json = document.toJSON();
  const locations = new Map<string, string>();
  const blockSemantics = (
    block: SerializedDocument["blocks"][number],
    location: string,
  ): unknown => {
    locations.set(block.id, location);
    if (block.kind === "pageBreak") return ["pageBreak"];
    if (block.kind === "table") {
      return ["table", block.rows.map((row) => row.map((cell) => runsText(cell)))];
    }
    return [
      "paragraph",
      runsText(block.runs),
      block.style.headingLevel ?? 0,
      block.style.list ? [block.style.list.kind, block.style.list.level ?? 0] : null,
    ];
  };
  const blocks = json.blocks.map((block, index) => blockSemantics(block, `body:${index}`));
  const sections = json.sections.map((section, sectionIndex) => {
    const stories = (kind: "header" | "footer") =>
      STORY_VARIANTS.map((variant) => {
        const { blocks } = (kind === "header" ? section.headers : section.footers)[variant];
        const semantics = blocks.map((block, blockIndex) =>
          blockSemantics(block, `${kind}:${sectionIndex}:${variant}:${blockIndex}`),
        );
        return blocks.length === 1 && isEmptyParagraph(blocks[0]!) ? [] : semantics;
      });
    return [
      section.startBlockIndex,
      section.titlePage === true,
      pageSemantics(section.page),
      stories("header"),
      stories("footer"),
    ];
  });
  const anchor = (blockId: string): string => {
    const location = locations.get(blockId);
    if (location === undefined) throw unsupported();
    return location;
  };
  // DOCX has no portable resolved-comment flag in the codec's package, and
  // readers list review items in document order rather than creation order.
  const comments = sortedEntries(
    json.comments.map((comment) => [
      anchor(comment.blockId),
      comment.start,
      comment.end,
      comment.replies.map((reply) => [reply.author, reply.text]),
    ]),
  );
  const changes = sortedEntries(
    json.changes.map((change) => [
      anchor(change.blockId),
      change.kind,
      change.start,
      change.end,
      change.author,
    ]),
  );
  const semantic = [1, json.evenAndOddHeaders === true, blocks, sections, comments, changes];
  return `sha256:${createHash("sha256").update(JSON.stringify(semantic)).digest("hex")}`;
}

/**
 * Word requires a paragraph in every header and footer, so readers take a
 * story with one empty paragraph for an empty story.
 */
function isEmptyParagraph(block: SerializedDocument["blocks"][number]): boolean {
  return (
    block.kind === "paragraph" &&
    runsText(block.runs) === "" &&
    !block.style.headingLevel &&
    !block.style.list
  );
}

function sortedEntries(entries: readonly unknown[]): readonly unknown[] {
  return entries
    .map((entry) => JSON.stringify(entry))
    .sort()
    .map((entry) => JSON.parse(entry) as unknown);
}

function runsText(runs: readonly SerializedTextRun[]): string {
  return runs.map((run) => run.text).join("");
}

/** Office stores page geometry in twentieths of a point. */
function pageSemantics(page: DocumentPageGeometry): readonly number[] {
  const twips = (value: number) => Math.round(value * 20);
  return [
    twips(page.widthPt),
    twips(page.heightPt),
    twips(page.marginTopPt),
    twips(page.marginRightPt),
    twips(page.marginBottomPt),
    twips(page.marginLeftPt),
    twips(page.headerPt ?? DEFAULT_HEADER_PT),
    twips(page.footerPt ?? DEFAULT_FOOTER_PT),
    twips(page.gutterPt ?? DEFAULT_GUTTER_PT),
  ];
}

function unsupported(): DocumentMaterializationError {
  return new DocumentMaterializationError("unsupported_semantics");
}
