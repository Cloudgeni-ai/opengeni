import type { ArtifactBinaryReader, ArtifactBinaryWriter } from "../editable-artifact-binary";
import {
  PRESENTATION_ARTIFACT_MAX_CHART_POINTS,
  PRESENTATION_ARTIFACT_MAX_CHART_SERIES,
  PRESENTATION_ARTIFACT_MAX_GROUP_CHILDREN,
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
  PRESENTATION_ARTIFACT_MAX_TABLE_CELLS,
  PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS,
  PRESENTATION_ARTIFACT_MAX_TABLE_ROWS,
  PRESENTATION_ARTIFACT_MAX_TEXT_BYTES,
} from "./constants";
import { readRichText, writeRichText } from "./rich-text";
import type {
  PresentationArtifactChartSeries,
  PresentationArtifactNewNode,
  PresentationArtifactNodeKind,
  PresentationArtifactTableCell,
} from "./types";
import {
  bad,
  coordinate,
  readCoordinate,
  readEndpoint,
  readFill,
  readId,
  readLine,
  readNumberVector,
  readRect,
  readString,
  readStringVector,
  readTransform,
  writeEndpoint,
  writeFill,
  writeId,
  writeLine,
  writeNumberVector,
  writeRect,
  writeString,
  writeStringVector,
  writeTransform,
} from "./values";

export function writeNewNode(
  writer: ArtifactBinaryWriter,
  node: PresentationArtifactNewNode,
): void {
  writeId(writer, node.id);
  writeString(writer, node.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
  writeRect(writer, node.bounds);
  writeTransform(writer, node.transform);
  writeNodeKind(writer, node.content);
}

export function readNewNode(reader: ArtifactBinaryReader): PresentationArtifactNewNode {
  return Object.freeze({
    id: readId(reader),
    name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
    bounds: readRect(reader),
    transform: readTransform(reader),
    content: readNodeKind(reader),
  });
}

export function writeNodeKind(
  writer: ArtifactBinaryWriter,
  node: PresentationArtifactNodeKind,
): void {
  if (node.kind === "shape") {
    writer.u8(0);
    writer.u8(
      (
        {
          "text-box": 0,
          rectangle: 1,
          "rounded-rectangle": 2,
          ellipse: 3,
          triangle: 4,
          "right-arrow": 5,
          line: 6,
        } as const
      )[node.geometry] ?? bad("shape geometry"),
    );
    writeFill(writer, node.fill);
    writeLine(writer, node.line);
    writer.bool(node.text !== null);
    if (node.text !== null) writeRichText(writer, node.text);
    writer.bool(node.placeholder !== null);
    if (node.placeholder !== null) {
      writeString(writer, node.placeholder.kind, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      writer.bool(node.placeholder.index !== null);
      if (node.placeholder.index !== null) writer.u32(node.placeholder.index);
    }
    return;
  }
  if (node.kind === "group") {
    writer.u8(1);
    for (const value of [
      node.childOffsetX,
      node.childOffsetY,
      node.childExtentWidth,
      node.childExtentHeight,
    ])
      writer.i64(coordinate(value, "presentation group coordinate"));
    writer.count(
      node.children.length,
      PRESENTATION_ARTIFACT_MAX_GROUP_CHILDREN,
      "presentation group children",
    );
    for (const id of node.children) writeId(writer, id);
    return;
  }
  if (node.kind === "connector") {
    writer.u8(2);
    writer.u8(
      node.connectorKind === "straight"
        ? 0
        : node.connectorKind === "elbow"
          ? 1
          : node.connectorKind === "curved"
            ? 2
            : bad("connector kind"),
    );
    writeEndpoint(writer, node.start);
    writeEndpoint(writer, node.end);
    writeLine(writer, node.line);
    return;
  }
  if (node.kind === "chart") {
    writer.u8(3);
    writer.u8(
      ({ bar: 0, line: 1, area: 2, pie: 3, doughnut: 4, scatter: 5, bubble: 6, radar: 7 } as const)[
        node.chartType
      ] ?? bad("chart type"),
    );
    writeRichText(writer, node.title);
    writer.count(
      node.series.length,
      PRESENTATION_ARTIFACT_MAX_CHART_SERIES,
      "presentation chart series",
    );
    let points = 0;
    for (const series of node.series) {
      writeString(writer, series.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      points +=
        series.categories.length +
        series.values.length +
        series.xValues.length +
        series.bubbleSizes.length;
      if (points > PRESENTATION_ARTIFACT_MAX_CHART_POINTS)
        throw new RangeError("presentation chart points exceed their limit");
      writeStringVector(writer, series.categories);
      writeNumberVector(writer, series.values);
      writeNumberVector(writer, series.xValues);
      writeNumberVector(writer, series.bubbleSizes);
    }
    writer.bool(node.hasLegend);
    return;
  }
  if (node.kind === "table") {
    writer.u8(4);
    const columns = node.rows[0]?.length ?? 0;
    const cells = node.rows.length * columns;
    if (
      node.rows.length === 0 ||
      columns === 0 ||
      node.rows.length > PRESENTATION_ARTIFACT_MAX_TABLE_ROWS ||
      columns > PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS ||
      cells > PRESENTATION_ARTIFACT_MAX_TABLE_CELLS ||
      node.rows.some((row) => row.length !== columns)
    )
      throw new RangeError("presentation table dimensions are invalid");
    writer.u32(node.rows.length);
    writer.u32(columns);
    for (const row of node.rows)
      for (const cell of row) {
        writer.bool(cell !== null);
        if (cell !== null) {
          writeRichText(writer, cell.text);
          writeFill(writer, cell.fill);
          writer.u16(cell.rowSpan);
          writer.u16(cell.columnSpan);
        }
      }
    writer.count(
      node.columnWidths.length,
      PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS,
      "presentation table widths",
    );
    for (const width of node.columnWidths)
      writer.i64(coordinate(width, "presentation table width"));
    writer.count(
      node.rowHeights.length,
      PRESENTATION_ARTIFACT_MAX_TABLE_ROWS,
      "presentation table heights",
    );
    for (const height of node.rowHeights)
      writer.i64(coordinate(height, "presentation table height"));
    writeLine(writer, node.line);
    return;
  }
  if (node.kind === "media") {
    if (!(node.digest instanceof Uint8Array) || node.digest.byteLength !== 32)
      throw new TypeError("presentation media digest must be 32 bytes");
    writer.u8(5);
    writer.bytes(node.digest);
    writeString(writer, node.contentType, 255);
    writeString(writer, node.altText, PRESENTATION_ARTIFACT_MAX_TEXT_BYTES);
    writer.u8(node.fit === "contain" ? 0 : node.fit === "cover" ? 1 : bad("media fit"));
    writer.u32(node.intrinsicWidth);
    writer.u32(node.intrinsicHeight);
    return;
  }
  return bad("presentation node kind");
}

export function readNodeKind(reader: ArtifactBinaryReader): PresentationArtifactNodeKind {
  const tag = reader.u8();
  if (tag === 0) {
    const geometryTag = reader.u8();
    const geometries = [
      "text-box",
      "rectangle",
      "rounded-rectangle",
      "ellipse",
      "triangle",
      "right-arrow",
      "line",
    ] as const;
    const geometry = geometries[geometryTag];
    if (!geometry) return bad("shape geometry");
    const fill = readFill(reader);
    const line = readLine(reader);
    const text = reader.bool("optional presentation text") ? readRichText(reader) : null;
    const placeholder = reader.bool("optional presentation placeholder")
      ? Object.freeze({
          kind: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
          index: reader.bool("optional placeholder index") ? reader.u32() : null,
        })
      : null;
    return Object.freeze({ kind: "shape", geometry, fill, line, text, placeholder });
  }
  if (tag === 1) {
    const childOffsetX = readCoordinate(reader, "presentation group coordinate");
    const childOffsetY = readCoordinate(reader, "presentation group coordinate");
    const childExtentWidth = readCoordinate(reader, "presentation group coordinate");
    const childExtentHeight = readCoordinate(reader, "presentation group coordinate");
    const count = reader.count(
      PRESENTATION_ARTIFACT_MAX_GROUP_CHILDREN,
      "presentation group children",
      16,
    );
    const children: string[] = [];
    for (let index = 0; index < count; index += 1) children.push(readId(reader));
    return Object.freeze({
      kind: "group",
      childOffsetX,
      childOffsetY,
      childExtentWidth,
      childExtentHeight,
      children: Object.freeze(children),
    });
  }
  if (tag === 2) {
    const kindTag = reader.u8();
    return Object.freeze({
      kind: "connector",
      connectorKind:
        kindTag === 0
          ? "straight"
          : kindTag === 1
            ? "elbow"
            : kindTag === 2
              ? "curved"
              : bad("connector kind"),
      start: readEndpoint(reader),
      end: readEndpoint(reader),
      line: readLine(reader),
    });
  }
  if (tag === 3) {
    const chartTag = reader.u8();
    const types = ["bar", "line", "area", "pie", "doughnut", "scatter", "bubble", "radar"] as const;
    const chartType = types[chartTag];
    if (!chartType) return bad("chart type");
    const title = readRichText(reader);
    const count = reader.count(PRESENTATION_ARTIFACT_MAX_CHART_SERIES, "presentation chart series");
    const series: PresentationArtifactChartSeries[] = [];
    let points = 0;
    for (let index = 0; index < count; index += 1) {
      const item = Object.freeze({
        name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
        categories: readStringVector(reader),
        values: readNumberVector(reader),
        xValues: readNumberVector(reader),
        bubbleSizes: readNumberVector(reader),
      });
      points +=
        item.categories.length + item.values.length + item.xValues.length + item.bubbleSizes.length;
      if (points > PRESENTATION_ARTIFACT_MAX_CHART_POINTS)
        throw new RangeError("presentation chart points exceed their limit");
      series.push(item);
    }
    return Object.freeze({
      kind: "chart",
      chartType,
      title,
      series: Object.freeze(series),
      hasLegend: reader.bool("presentation boolean"),
    });
  }
  if (tag === 4) {
    const rowCount = reader.count(PRESENTATION_ARTIFACT_MAX_TABLE_ROWS, "presentation table rows");
    const columnCount = reader.count(
      PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS,
      "presentation table columns",
    );
    const cells = rowCount * columnCount;
    if (rowCount === 0 || columnCount === 0 || cells > PRESENTATION_ARTIFACT_MAX_TABLE_CELLS)
      throw new RangeError("presentation table dimensions are invalid");
    const rows: (readonly (PresentationArtifactTableCell | null)[])[] = [];
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const row: (PresentationArtifactTableCell | null)[] = [];
      for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1)
        row.push(
          reader.bool("optional table cell")
            ? Object.freeze({
                text: readRichText(reader),
                fill: readFill(reader),
                rowSpan: reader.u16(),
                columnSpan: reader.u16(),
              })
            : null,
        );
      rows.push(Object.freeze(row));
    }
    const widthCount = reader.count(
      PRESENTATION_ARTIFACT_MAX_TABLE_COLUMNS,
      "presentation table widths",
      8,
    );
    const columnWidths: number[] = [];
    for (let index = 0; index < widthCount; index += 1)
      columnWidths.push(readCoordinate(reader, "presentation table width"));
    const heightCount = reader.count(
      PRESENTATION_ARTIFACT_MAX_TABLE_ROWS,
      "presentation table heights",
      8,
    );
    const rowHeights: number[] = [];
    for (let index = 0; index < heightCount; index += 1)
      rowHeights.push(readCoordinate(reader, "presentation table height"));
    return Object.freeze({
      kind: "table",
      rows: Object.freeze(rows),
      columnWidths: Object.freeze(columnWidths),
      rowHeights: Object.freeze(rowHeights),
      line: readLine(reader),
    });
  }
  if (tag === 5) {
    const digest = reader.bytes(32).slice();
    const contentType = readString(reader, 255);
    const altText = readString(reader, PRESENTATION_ARTIFACT_MAX_TEXT_BYTES);
    const fitTag = reader.u8();
    return Object.freeze({
      kind: "media",
      digest,
      contentType,
      altText,
      fit: fitTag === 0 ? "contain" : fitTag === 1 ? "cover" : bad("media fit"),
      intrinsicWidth: reader.u32(),
      intrinsicHeight: reader.u32(),
    });
  }
  return bad("presentation node kind");
}

export function nodeKindTag(kind: PresentationArtifactNodeKind["kind"]): number {
  return kind === "shape"
    ? 0
    : kind === "group"
      ? 1
      : kind === "connector"
        ? 2
        : kind === "chart"
          ? 3
          : kind === "table"
            ? 4
            : kind === "media"
              ? 5
              : bad("presentation node kind");
}

export function readNodeKindTag(tag: number): PresentationArtifactNodeKind["kind"] {
  return tag === 0
    ? "shape"
    : tag === 1
      ? "group"
      : tag === 2
        ? "connector"
        : tag === 3
          ? "chart"
          : tag === 4
            ? "table"
            : tag === 5
              ? "media"
              : bad("presentation node kind");
}
