import type {
  Presentation,
  PresentationChart,
  PresentationElement,
  PresentationFill,
  PresentationGroup,
  PresentationImage,
  PresentationLine,
  PresentationShape,
  PresentationTable,
  Slide,
} from "@opengeni/artifact-tool/reference";
import { MAX_EDITOR_GEOMETRY, finite, normalizeEditorPosition } from "./objects";
import type {
  PresentationEditorProjection,
  PresentationProjectionElement,
  PresentationProjectionFill,
  PresentationProjectionLine,
  PresentationProjectionTextStyle,
  PresentationSlideProjection,
} from "./types";

const MAX_PROJECTION_SLIDES = 100_000;

const MAX_PROJECTION_ELEMENTS_PER_SLIDE = 100_000;

const MAX_PROJECTION_GROUP_DEPTH = 16;

const MAX_PROJECTION_TABLE_CELLS = 1_000_000;

const MAX_PROJECTION_TEXT = 1_000_000;

type PresentationProjectionView = {
  presentation: Presentation;
  slideById: Map<string, PresentationSlideProjection>;
  elementById: Map<string, PresentationProjectionElement>;
};

export function presentationViewFromProjection(
  projection: PresentationEditorProjection,
): PresentationProjectionView {
  if (projection.slides.length > MAX_PROJECTION_SLIDES) {
    throw new Error(`Presentation projection exceeds ${MAX_PROJECTION_SLIDES} slides`);
  }
  const slideById = new Map<string, PresentationSlideProjection>();
  const elementById = new Map<string, PresentationProjectionElement>();
  const slideSize = {
    width: Math.min(MAX_EDITOR_GEOMETRY, Math.max(1, finite(projection.slideSize.width, 1))),
    height: Math.min(MAX_EDITOR_GEOMETRY, Math.max(1, finite(projection.slideSize.height, 1))),
  };
  const slides = projection.slides.map((slideProjection) => {
    if (slideProjection.elements.length > MAX_PROJECTION_ELEMENTS_PER_SLIDE) {
      throw new Error(
        `Slide ${slideProjection.id} exceeds ${MAX_PROJECTION_ELEMENTS_PER_SLIDE} projected objects`,
      );
    }
    slideById.set(slideProjection.id, slideProjection);
    const elements = slideProjection.elements.map((element) =>
      presentationElementView(element, elementById, 0),
    );
    return {
      id: slideProjection.id,
      title: boundedProjectionText(slideProjection.title ?? ""),
      background: { fill: cloneProjectionFill(slideProjection.background ?? "white") },
      elements,
    } as unknown as Slide;
  });
  return {
    presentation: {
      slideSize,
      slides: { items: slides },
    } as unknown as Presentation,
    slideById,
    elementById,
  };
}

function presentationElementView(
  element: PresentationProjectionElement,
  byId: Map<string, PresentationProjectionElement>,
  depth: number,
): PresentationElement {
  if (depth > MAX_PROJECTION_GROUP_DEPTH) {
    throw new Error(`Presentation group depth exceeds ${MAX_PROJECTION_GROUP_DEPTH}`);
  }
  byId.set(element.id, element);
  const position = normalizeEditorPosition(element.position);
  switch (element.kind) {
    case "shape": {
      const text = mutableProjectionText(element.text, element.textStyle);
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        geometry: element.geometry,
        position,
        fill: cloneProjectionFill(
          element.fill ?? (element.geometry === "textbox" ? "none" : "white"),
        ),
        line: cloneProjectionLine(element.line),
        rotation: finite(element.rotation ?? 0, 0),
        borderRadius: element.borderRadius,
        text,
      } as unknown as PresentationShape;
    }
    case "chart":
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        type: element.type,
        position,
        title: boundedProjectionText(element.title ?? ""),
        series: {
          items: element.series.map((series) => ({
            name: boundedProjectionText(series.name),
            categories: (series.categories ?? []).map(boundedProjectionText),
            values: series.values.map((value) => finite(value, 0)),
            xValues: (series.xValues ?? []).map((value) => finite(value, 0)),
            bubbleSizes: (series.bubbleSizes ?? []).map((value) => finite(value, 0)),
            fill: series.fill ? cloneProjectionFill(series.fill) : undefined,
            line: cloneProjectionLine(series.line),
          })),
        },
        xAxis: element.xAxis ? { ...element.xAxis } : undefined,
        yAxis: element.yAxis ? { ...element.yAxis } : undefined,
        dataLabels: element.dataLabels ? { ...element.dataLabels } : undefined,
      } as unknown as PresentationChart;
    case "image": {
      const source = safeProjectionImageSource(element.source);
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        position,
        alt: boundedProjectionText(element.alt ?? ""),
        prompt: element.prompt ? boundedProjectionText(element.prompt) : undefined,
        fit: element.fit ?? "contain",
        crop: element.crop ? { ...element.crop } : undefined,
        geometry: element.geometry ?? "rect",
        borderRadius: element.borderRadius,
        rotation: finite(element.rotation ?? 0, 0),
        flipHorizontal: element.flipHorizontal ?? false,
        flipVertical: element.flipVertical ?? false,
        sourceForSvg: () => source,
      } as unknown as PresentationImage;
    }
    case "table": {
      const columns = element.rows[0]?.length ?? 0;
      if (
        columns <= 0 ||
        element.rows.some((row) => row.length !== columns) ||
        element.rows.length * columns > MAX_PROJECTION_TABLE_CELLS
      ) {
        throw new Error(`Table ${element.id} has an invalid or oversized projected grid`);
      }
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        position,
        rows: element.rows.map((row) =>
          row.map((cell) =>
            cell
              ? {
                  text: mutableProjectionText(cell.text, cell.textStyle),
                  fill: cloneProjectionFill(cell.fill ?? "white"),
                  rowSpan: boundedSpan(cell.rowSpan),
                  colSpan: boundedSpan(cell.colSpan),
                }
              : null,
          ),
        ),
        columnWidths: [...(element.columnWidths ?? [])],
        rowHeights: [...(element.rowHeights ?? [])],
        fill: cloneProjectionFill(element.fill ?? "white"),
        line: cloneProjectionLine(element.line),
        textStyle: { ...(element.textStyle ?? {}) },
      } as unknown as PresentationTable;
    }
    case "group":
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        position,
        childOffset: {
          left: finite(element.childOffset.left, 0),
          top: finite(element.childOffset.top, 0),
        },
        childExtent: {
          width: Math.max(1, finite(element.childExtent.width, 1)),
          height: Math.max(1, finite(element.childExtent.height, 1)),
        },
        rotation: finite(element.rotation ?? 0, 0),
        flipHorizontal: element.flipHorizontal ?? false,
        flipVertical: element.flipVertical ?? false,
        children: element.children.map((child) => presentationElementView(child, byId, depth + 1)),
      } as unknown as PresentationGroup;
    case "connector":
      return {
        id: element.id,
        name: boundedProjectionText(element.name),
        __projectionReadOnly: element.readOnly ?? false,
        geometry: "line",
        position,
        fill: "none",
        line: cloneProjectionLine(element.line),
        rotation: 0,
        text: mutableProjectionText("", undefined),
      } as unknown as PresentationShape;
  }
}

function mutableProjectionText(
  initial: string,
  style: PresentationProjectionTextStyle | undefined,
): PresentationShape["text"] {
  let value = boundedProjectionText(initial);
  return {
    style: { ...(style ?? {}) },
    set(next: string) {
      value = boundedProjectionText(next);
    },
    toString() {
      return value;
    },
  } as PresentationShape["text"];
}

function cloneProjectionFill(fill: PresentationProjectionFill): PresentationFill {
  return typeof fill === "string" ? fill : { ...fill };
}

function cloneProjectionLine(line: PresentationProjectionLine | undefined): PresentationLine {
  return {
    style: line?.style ?? "solid",
    fill: line?.fill ? cloneProjectionFill(line.fill) : "slate-900",
    width: Math.max(0, finite(line?.width ?? 1, 1)),
  };
}

function boundedProjectionText(value: string): string {
  return value.slice(0, MAX_PROJECTION_TEXT);
}

function boundedSpan(value: number | undefined): number {
  return Math.max(1, Math.min(10_000, Math.floor(finite(value ?? 1, 1))));
}

function safeProjectionImageSource(source: string | undefined): string | undefined {
  if (!source || source.length > 64 * 1024 * 1024) return undefined;
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(source) || source.startsWith("blob:")) {
    return source;
  }
  try {
    const base = globalThis.location?.href;
    if (!base) return undefined;
    const url = new URL(source, base);
    return url.origin === globalThis.location.origin && /^https?:$/.test(url.protocol)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
