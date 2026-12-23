import { type CSSProperties, type ReactNode, useLayoutEffect, useRef } from "react";
import type { DocumentLayoutMode, DocumentProjectionPageGeometry } from "./types";
import {
  type DocumentViewBlock,
  type DocumentViewModel,
  type DocumentViewPageBreak,
  isDocumentPageBreak,
  isDocumentParagraph,
  isDocumentTable,
} from "./view-model";

type ProjectedBlock = {
  block: Exclude<DocumentViewBlock, DocumentViewPageBreak>;
  height: number;
  listOrdinal?: number | undefined;
};

type ProjectedPage = {
  key: string;
  blocks: ProjectedBlock[];
  height: number;
  minimumHeight: number;
  page: DocumentProjectionPageGeometry;
};

export type RenderedPage = ProjectedPage & {
  naturalHeight: number;
  renderScale: number;
};

type PageAxis = {
  offsets: Float64Array;
  total: number;
};

export type PageScrollAnchor = {
  axis: PageAxis;
  key: string;
  offset: number;
  scrollTop: number;
};

export const POINT_TO_CSS_PIXEL = 4 / 3;

export const DEFAULT_VIEWPORT_HEIGHT = 640;

export const RESPONSIVE_CONTINUOUS_LAYOUT_WIDTH = 640;

export const PAGINATED_GAP = 24;

export const CONTINUOUS_GAP = 1;

export function MeasuredPageBody({
  pageKey,
  measureToken,
  onHeight,
  className,
  style,
  children,
}: {
  pageKey: string;
  measureToken: string | number;
  onHeight: (key: string, height: number) => void;
  className: string;
  style: CSSProperties;
  children: ReactNode;
}) {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    const report = () => onHeight(pageKey, Math.max(node.clientHeight, node.scrollHeight));
    report();
    if (!globalThis.ResizeObserver) return;
    const observer = new globalThis.ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measureToken, onHeight, pageKey]);
  return (
    <div ref={nodeRef} className={className} style={style}>
      {children}
    </div>
  );
}

export function projectPages(
  document: DocumentViewModel,
  layout: DocumentLayoutMode,
): ProjectedPage[] {
  const pages: ProjectedPage[] = [];
  const sections = document.sections.items;
  let sectionIndex = 0;
  let pageGeometry = sections[0]?.page ?? document.page;
  let blocks: ProjectedBlock[] = [];
  let used = 0;
  let pageIndex = 0;
  let numberOrdinal = 0;

  const flush = (force = false) => {
    if (blocks.length === 0 && !force) return;
    const physicalPageHeight = pageGeometry.heightPt * POINT_TO_CSS_PIXEL;
    const pageVerticalChrome =
      (pageGeometry.marginTopPt + pageGeometry.marginBottomPt) * POINT_TO_CSS_PIXEL;
    pages.push({
      key: `${layout}:${sections[sectionIndex]?.id ?? "default"}:${pageIndex++}:${blocks[0]?.block.id ?? "blank"}`,
      blocks,
      height:
        layout === "paginated"
          ? Math.max(physicalPageHeight, used + pageVerticalChrome)
          : Math.max(1, used + 48),
      minimumHeight: layout === "paginated" ? physicalPageHeight : 1,
      page: { ...pageGeometry },
    });
    blocks = [];
    used = 0;
  };

  for (let blockIndex = 0; blockIndex < document.blocks.items.length; blockIndex += 1) {
    while (
      sectionIndex + 1 < sections.length &&
      sections[sectionIndex + 1]!.startBlockIndex <= blockIndex
    ) {
      flush();
      sectionIndex += 1;
      pageGeometry = sections[sectionIndex]!.page;
    }
    const block = document.blocks.items[blockIndex]!;
    if (isDocumentPageBreak(block)) {
      flush(true);
      numberOrdinal = 0;
      continue;
    }
    if (isDocumentParagraph(block) && block.style.pageBreakBefore) flush();
    const height = estimateBlockHeight(block);
    const physicalPageHeight = pageGeometry.heightPt * POINT_TO_CSS_PIXEL;
    const usableHeight = Math.max(
      120,
      physicalPageHeight -
        (pageGeometry.marginTopPt + pageGeometry.marginBottomPt) * POINT_TO_CSS_PIXEL,
    );
    const targetHeight = layout === "paginated" ? usableHeight : Math.max(560, usableHeight);
    if (blocks.length > 0 && used + height > targetHeight) flush();
    if (isDocumentParagraph(block) && block.style.list?.kind === "number") {
      numberOrdinal += 1;
    } else {
      numberOrdinal = 0;
    }
    blocks.push({
      block,
      height,
      listOrdinal:
        isDocumentParagraph(block) && block.style.list?.kind === "number"
          ? numberOrdinal
          : undefined,
    });
    used += height;
  }
  flush();
  return pages;
}

function estimateBlockHeight(block: Exclude<DocumentViewBlock, DocumentViewPageBreak>): number {
  if (isDocumentTable(block)) {
    return Math.max(48, block.rows.length * 38 + 16);
  }
  const fontSize = block.runs.reduce(
    (largest, run) => Math.max(largest, run.style.fontSizePt ?? 11),
    block.style.headingLevel ? Math.max(14, 26 - block.style.headingLevel * 2) : 11,
  );
  const lineHeight = fontSize * POINT_TO_CSS_PIXEL * (block.style.lineHeight ?? 1.35);
  const lines = Math.max(
    1,
    block.text
      .split("\n")
      .reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 72)), 0),
  );
  return Math.max(
    28,
    lines * lineHeight +
      ((block.style.spaceBeforePt ?? 2) + (block.style.spaceAfterPt ?? 6)) * POINT_TO_CSS_PIXEL,
  );
}

export function buildPageAxis(pages: ProjectedPage[], gap: number): PageAxis {
  const offsets = new Float64Array(pages.length + 1);
  for (let index = 0; index < pages.length; index += 1) {
    offsets[index + 1] = offsets[index]! + pages[index]!.height + gap;
  }
  return { offsets, total: Math.max(1, (offsets[pages.length] ?? 0) - gap) };
}

export function pageAtOffset(axis: PageAxis, count: number, offset: number): number {
  if (count <= 1) return 0;
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (axis.offsets[middle + 1]! <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, Math.min(count - 1, low));
}

export function visiblePageIndexes(
  axis: PageAxis,
  count: number,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
  required: number,
): number[] {
  if (count === 0) return [];
  const start = Math.max(0, pageAtOffset(axis, count, scrollTop) - overscan);
  const end = Math.min(count, pageAtOffset(axis, count, scrollTop + viewportHeight) + overscan + 1);
  const indexes = Array.from({ length: end - start }, (_, index) => start + index);
  if (required >= 0 && (required < start || required >= end)) indexes.push(required);
  return indexes.sort((left, right) => left - right);
}

export function responsiveDocumentPageScale(
  page: DocumentProjectionPageGeometry,
  viewportWidth: number,
): number {
  if (viewportWidth <= 0) return 1;
  const naturalWidth = page.widthPt * POINT_TO_CSS_PIXEL;
  // Below this scale the page text becomes too small to read in a narrow dock.
  // The viewport can pan horizontally without changing the chosen layout.
  return Math.min(1, Math.max(0.75, (viewportWidth - 32) / naturalWidth));
}

export function pageContentStyle(
  page: DocumentProjectionPageGeometry,
  layout: DocumentLayoutMode,
): CSSProperties {
  if (layout === "continuous") {
    return {
      padding: "24px clamp(12px, 4cqw, 72px)",
    };
  }
  return {
    paddingTop: `${page.marginTopPt * POINT_TO_CSS_PIXEL}px`,
    paddingRight: `${page.marginRightPt * POINT_TO_CSS_PIXEL}px`,
    paddingBottom: `${page.marginBottomPt * POINT_TO_CSS_PIXEL}px`,
    paddingLeft: `${page.marginLeftPt * POINT_TO_CSS_PIXEL}px`,
  };
}
