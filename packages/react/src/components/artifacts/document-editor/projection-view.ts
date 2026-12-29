import type {
  DocumentEditorProjection,
  DocumentProjectionPageGeometry,
  DocumentProjectionParagraphStyle,
  DocumentProjectionSection,
  DocumentProjectionTextStyle,
} from "./types";
import type {
  DocumentViewBlock,
  DocumentViewChange,
  DocumentViewComment,
  DocumentViewModel,
  DocumentViewPageBreak,
  DocumentViewParagraph,
  DocumentViewTable,
  DocumentViewTextRun,
} from "./view-model";

const MAX_PROJECTION_BLOCKS = 100_000;

const MAX_PROJECTION_TABLE_CELLS = 1_000_000;

const MAX_PROJECTION_ANNOTATIONS = 100_000;

const MAX_PROJECTION_TEXT = 1_000_000;

export const EMPTY_COMMENTS: readonly DocumentViewComment[] = [];

export const EMPTY_CHANGES: readonly DocumentViewChange[] = [];

type DocumentProjectionView = {
  document: DocumentViewModel;
  externalIdByInternal: Map<string, string>;
};

export function documentViewFromProjection(
  projection: DocumentEditorProjection,
): DocumentProjectionView {
  if (projection.blocks.length > MAX_PROJECTION_BLOCKS) {
    throw new Error(`Document projection exceeds ${MAX_PROJECTION_BLOCKS} blocks`);
  }
  if (
    (projection.comments?.length ?? 0) > MAX_PROJECTION_ANNOTATIONS ||
    (projection.changes?.length ?? 0) > MAX_PROJECTION_ANNOTATIONS
  ) {
    throw new Error(`Document projection exceeds ${MAX_PROJECTION_ANNOTATIONS} annotations`);
  }
  const sections = [...(projection.sections ?? [])].sort(
    (left, right) => left.startBlockIndex - right.startBlockIndex,
  );
  if (
    sections.some(
      (section, index) =>
        section.startBlockIndex < 0 ||
        (index > 0 && section.startBlockIndex <= sections[index - 1]!.startBlockIndex),
    )
  ) {
    throw new Error("Document projection sections must have unique increasing block indexes");
  }
  const firstPage = sections[0]?.startBlockIndex === 0 ? sections[0].page : projection.page;
  validateProjectionPage(firstPage);
  const externalIdByInternal = new Map<string, string>();
  const paragraphByExternal = new Map<string, DocumentViewParagraph>();
  const objects = new Map<string, unknown>();
  const blocks: DocumentViewBlock[] = [];
  const documentSections: DocumentProjectionSection[] = [];
  const comments: DocumentViewComment[] = [];
  const changes: DocumentViewChange[] = [];
  const seenIds = new Set<string>();
  const remember = (internalId: string, externalId: string, value: unknown) => {
    if (!externalId || seenIds.has(externalId)) {
      throw new Error(`Document projection contains an invalid or duplicate id: ${externalId}`);
    }
    seenIds.add(externalId);
    externalIdByInternal.set(internalId, externalId);
    objects.set(internalId, value);
  };

  let revision = 0;
  let localParagraphId = 0;
  const changed = () => {
    revision += 1;
  };
  const document: DocumentViewModel = {
    get revision() {
      return revision;
    },
    page: copyDocumentPage(firstPage),
    blocks: {
      items: blocks,
      addParagraph(text = "") {
        let id: string;
        do {
          localParagraphId += 1;
          id = `projection-paragraph-${localParagraphId}`;
        } while (objects.has(id));
        const paragraph = new ProjectionParagraphView(id, [{ text, style: {} }], {}, changed);
        blocks.push(paragraph);
        objects.set(id, paragraph);
        changed();
        return paragraph;
      },
    },
    sections: { items: documentSections },
    comments: { items: comments },
    changes: { items: changes },
    resolve(id) {
      const value = objects.get(id);
      if (!value) throw new Error(`Unknown document object id: ${id}`);
      return value;
    },
  };

  let sectionIndex = sections[0]?.startBlockIndex === 0 ? 1 : 0;
  if (sections[0]?.startBlockIndex === 0) {
    const projectedSection = sections[0]!;
    validateProjectionPage(projectedSection.page);
    const section = {
      ...projectedSection,
      page: copyDocumentPage(projectedSection.page),
    };
    documentSections.push(section);
    remember(section.id, projectedSection.id, section);
  } else {
    documentSections.push({
      id: "projection-default-section",
      startBlockIndex: 0,
      page: copyDocumentPage(firstPage),
    });
  }
  for (let blockIndex = 0; blockIndex < projection.blocks.length; blockIndex += 1) {
    while (sections[sectionIndex]?.startBlockIndex === blockIndex) {
      const projectedSection = sections[sectionIndex]!;
      validateProjectionPage(projectedSection.page);
      const section = {
        ...projectedSection,
        page: copyDocumentPage(projectedSection.page),
      };
      documentSections.push(section);
      remember(section.id, projectedSection.id, section);
      sectionIndex += 1;
    }
    const projectedBlock = projection.blocks[blockIndex]!;
    if (projectedBlock.kind === "paragraph") {
      const paragraph = new ProjectionParagraphView(
        projectedBlock.id,
        projectedBlock.runs.length > 0
          ? projectedBlock.runs.map((run) => ({
              text: run.text.slice(0, MAX_PROJECTION_TEXT),
              style: { ...(run.style ?? {}) },
            }))
          : [{ text: "", style: {} }],
        { ...(projectedBlock.style ?? {}) },
        changed,
      );
      blocks.push(paragraph);
      remember(paragraph.id, projectedBlock.id, paragraph);
      paragraphByExternal.set(projectedBlock.id, paragraph);
    } else if (projectedBlock.kind === "table") {
      const columns = projectedBlock.rows.reduce(
        (maximum, row) => Math.max(maximum, row.length),
        0,
      );
      if (
        projectedBlock.rows.length === 0 ||
        columns === 0 ||
        projectedBlock.rows.some((row) => row.length !== columns)
      ) {
        throw new Error(`Document table ${projectedBlock.id} must be a non-empty rectangle`);
      }
      if (projectedBlock.rows.length * columns > MAX_PROJECTION_TABLE_CELLS) {
        throw new Error(`Document table ${projectedBlock.id} exceeds the projected cell limit`);
      }
      const table: DocumentViewTable = {
        kind: "table",
        id: projectedBlock.id,
        rows: projectedBlock.rows.map((row) =>
          row.map((cell) =>
            cell.length > 0
              ? cell.map((run) => ({
                  text: run.text.slice(0, MAX_PROJECTION_TEXT),
                  style: { ...(run.style ?? {}) },
                }))
              : [{ text: "", style: {} }],
          ),
        ),
        style: { ...(projectedBlock.style ?? {}) },
      };
      blocks.push(table);
      remember(table.id, projectedBlock.id, table);
    } else {
      const pageBreak: DocumentViewPageBreak = {
        kind: "pageBreak",
        id: projectedBlock.id,
      };
      blocks.push(pageBreak);
      remember(pageBreak.id, projectedBlock.id, pageBreak);
    }
  }
  while (sections[sectionIndex]?.startBlockIndex === projection.blocks.length) {
    const projectedSection = sections[sectionIndex]!;
    validateProjectionPage(projectedSection.page);
    const section = {
      ...projectedSection,
      page: copyDocumentPage(projectedSection.page),
    };
    documentSections.push(section);
    remember(section.id, projectedSection.id, section);
    sectionIndex += 1;
  }
  if (sectionIndex < sections.length) {
    throw new Error("Document projection section starts beyond the projected blocks");
  }

  for (const projected of projection.comments ?? []) {
    const paragraph = paragraphByExternal.get(projected.blockId);
    const first = projected.replies[0];
    if (!paragraph || !first) continue;
    if (
      !Number.isSafeInteger(projected.start) ||
      !Number.isSafeInteger(projected.end) ||
      projected.start < 0 ||
      projected.end < projected.start ||
      projected.end > paragraph.text.length
    ) {
      throw new Error(`Document comment ${projected.id} has an invalid range`);
    }
    const thread: DocumentViewComment = {
      ...projected,
      replies: projected.replies.map((reply) => ({ ...reply })),
    };
    comments.push(thread);
    remember(thread.id, projected.id, thread);
  }
  for (const projected of projection.changes ?? []) {
    const paragraph = paragraphByExternal.get(projected.blockId);
    if (!paragraph) continue;
    if (
      !Number.isSafeInteger(projected.start) ||
      !Number.isSafeInteger(projected.end) ||
      projected.start < 0 ||
      projected.end <= projected.start ||
      projected.end > paragraph.text.length
    ) {
      throw new Error(`Document tracked change ${projected.id} has an invalid range`);
    }
    const change: DocumentViewChange = { ...projected };
    changes.push(change);
    remember(change.id, projected.id, change);
  }
  return { document, externalIdByInternal };
}

function copyDocumentPage(page: DocumentProjectionPageGeometry): DocumentProjectionPageGeometry {
  return {
    widthPt: page.widthPt,
    heightPt: page.heightPt,
    marginTopPt: page.marginTopPt,
    marginRightPt: page.marginRightPt,
    marginBottomPt: page.marginBottomPt,
    marginLeftPt: page.marginLeftPt,
    ...(page.headerPt === undefined ? {} : { headerPt: page.headerPt }),
    ...(page.footerPt === undefined ? {} : { footerPt: page.footerPt }),
    ...(page.gutterPt === undefined ? {} : { gutterPt: page.gutterPt }),
  };
}

class ProjectionParagraphView implements DocumentViewParagraph {
  readonly kind = "paragraph" as const;
  private runStorage: DocumentViewTextRun[];
  readonly style: DocumentProjectionParagraphStyle;

  constructor(
    readonly id: string,
    runs: readonly DocumentViewTextRun[],
    style: DocumentProjectionParagraphStyle,
    private readonly changed: () => void,
  ) {
    this.runStorage = normalizeProjectionRuns(runs);
    this.style = { ...style, ...(style.list ? { list: { ...style.list } } : {}) };
  }

  get runs(): readonly DocumentViewTextRun[] {
    return this.runStorage;
  }

  get text(): string {
    return this.runStorage.map((run) => run.text).join("");
  }

  set text(value: string) {
    const current = this.text;
    if (current === value) return;
    let start = 0;
    while (start < current.length && start < value.length && current[start] === value[start]) {
      start += 1;
    }
    let currentEnd = current.length;
    let valueEnd = value.length;
    while (
      currentEnd > start &&
      valueEnd > start &&
      current[currentEnd - 1] === value[valueEnd - 1]
    ) {
      currentEnd -= 1;
      valueEnd -= 1;
    }
    const inheritedStyle = projectionStyleAt(this.runStorage, start);
    this.runStorage = normalizeProjectionRuns([
      ...sliceProjectionRuns(this.runStorage, 0, start),
      ...(valueEnd > start ? [{ text: value.slice(start, valueEnd), style: inheritedStyle }] : []),
      ...sliceProjectionRuns(this.runStorage, currentEnd, current.length),
    ]);
    this.changed();
  }

  format({
    start,
    end,
    style,
  }: {
    start: number;
    end: number;
    style: Partial<DocumentProjectionTextStyle>;
  }): void {
    const textLength = this.text.length;
    if (start < 0 || end <= start || end > textLength || Object.keys(style).length === 0) return;
    this.runStorage = normalizeProjectionRuns([
      ...sliceProjectionRuns(this.runStorage, 0, start),
      ...sliceProjectionRuns(this.runStorage, start, end).map((run) => ({
        text: run.text,
        style: { ...run.style, ...style },
      })),
      ...sliceProjectionRuns(this.runStorage, end, textLength),
    ]);
    this.changed();
  }
}

function sliceProjectionRuns(
  runs: readonly DocumentViewTextRun[],
  start: number,
  end: number,
): DocumentViewTextRun[] {
  if (end <= start) return [];
  const result: DocumentViewTextRun[] = [];
  let offset = 0;
  for (const run of runs) {
    const runEnd = offset + run.text.length;
    const overlapStart = Math.max(start, offset);
    const overlapEnd = Math.min(end, runEnd);
    if (overlapEnd > overlapStart) {
      result.push({
        text: run.text.slice(overlapStart - offset, overlapEnd - offset),
        style: { ...run.style },
      });
    }
    offset = runEnd;
    if (offset >= end) break;
  }
  return result;
}

function normalizeProjectionRuns(runs: readonly DocumentViewTextRun[]): DocumentViewTextRun[] {
  const normalized: DocumentViewTextRun[] = [];
  for (const run of runs) {
    if (!run.text && runs.length > 1) continue;
    const style = { ...run.style };
    const previous = normalized.at(-1);
    if (previous && sameProjectionStyle(previous.style, style)) {
      normalized[normalized.length - 1] = { text: previous.text + run.text, style };
    } else {
      normalized.push({ text: run.text, style });
    }
  }
  return normalized.length > 0 ? normalized : [{ text: "", style: {} }];
}

function projectionStyleAt(
  runs: readonly DocumentViewTextRun[],
  offset: number,
): DocumentProjectionTextStyle {
  let cursor = 0;
  for (const run of runs) {
    const end = cursor + run.text.length;
    if (offset <= end) return { ...run.style };
    cursor = end;
  }
  return { ...(runs.at(-1)?.style ?? {}) };
}

function sameProjectionStyle(
  left: DocumentProjectionTextStyle,
  right: DocumentProjectionTextStyle,
): boolean {
  return (
    left.fontFamily === right.fontFamily &&
    left.fontSizePt === right.fontSizePt &&
    left.color === right.color &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.underline === right.underline &&
    left.strike === right.strike
  );
}

function validateProjectionPage(page: DocumentProjectionPageGeometry): void {
  const values = [
    page.widthPt,
    page.heightPt,
    page.marginTopPt,
    page.marginRightPt,
    page.marginBottomPt,
    page.marginLeftPt,
  ];
  if (
    values.some((value) => !Number.isFinite(value) || value < 0) ||
    page.widthPt <= 0 ||
    page.heightPt <= 0 ||
    page.marginLeftPt + page.marginRightPt >= page.widthPt ||
    page.marginTopPt + page.marginBottomPt >= page.heightPt
  ) {
    throw new Error("Document projection contains invalid page geometry");
  }
}
