import type { ArtifactBinaryReader, ArtifactBinaryWriter } from "../editable-artifact-binary";
import {
  PRESENTATION_ARTIFACT_MAX_CHART_POINTS,
  PRESENTATION_ARTIFACT_MAX_COORDINATE,
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
} from "./constants";
import type {
  PresentationArtifactConnectorEndpoint,
  PresentationArtifactFill,
  PresentationArtifactLine,
  PresentationArtifactOwner,
  PresentationArtifactRect,
  PresentationArtifactTransform,
} from "./types";

export function writeId(writer: ArtifactBinaryWriter, id: string): void {
  writer.stableId(id, "presentation id");
}

export function readId(reader: ArtifactBinaryReader): string {
  return reader.stableId("presentation id");
}

export function writeOptionalId(writer: ArtifactBinaryWriter, id: string | null): void {
  writer.bool(id !== null);
  if (id !== null) writeId(writer, id);
}

export function readOptionalId(reader: ArtifactBinaryReader): string | null {
  return reader.bool("optional presentation id") ? readId(reader) : null;
}

export function writeString(writer: ArtifactBinaryWriter, value: string, maximum: number): void {
  writer.string(value, maximum, "presentation string");
}

export function readString(reader: ArtifactBinaryReader, maximum: number): string {
  return reader.string(maximum, "presentation string");
}

export function writeOwner(writer: ArtifactBinaryWriter, owner: PresentationArtifactOwner): void {
  writer.u8(
    owner.kind === "master"
      ? 0
      : owner.kind === "layout"
        ? 1
        : owner.kind === "slide"
          ? 2
          : bad("presentation owner"),
  );
  writeId(writer, owner.id);
}

export function readOwner(reader: ArtifactBinaryReader): PresentationArtifactOwner {
  const tag = reader.u8();
  const id = readId(reader);
  return Object.freeze({
    kind:
      tag === 0 ? "master" : tag === 1 ? "layout" : tag === 2 ? "slide" : bad("presentation owner"),
    id,
  });
}

export function writeFill(writer: ArtifactBinaryWriter, fill: PresentationArtifactFill): void {
  if (fill.kind === "none") writer.u8(0);
  else if (fill.kind === "solid") {
    writer.u8(1);
    writer.u32(fill.color);
  } else bad("presentation fill");
}

export function readFill(reader: ArtifactBinaryReader): PresentationArtifactFill {
  const tag = reader.u8();
  if (tag === 0) return Object.freeze({ kind: "none" });
  if (tag === 1) return Object.freeze({ kind: "solid", color: reader.u32() });
  return bad("presentation fill");
}

export function writeLine(writer: ArtifactBinaryWriter, line: PresentationArtifactLine): void {
  writeFill(writer, line.fill);
  writer.i64(coordinate(line.width, "presentation line width"));
  writer.u8(
    line.dash === "solid"
      ? 0
      : line.dash === "dash"
        ? 1
        : line.dash === "dot"
          ? 2
          : bad("presentation line dash"),
  );
}

export function readLine(reader: ArtifactBinaryReader): PresentationArtifactLine {
  const fill = readFill(reader);
  const width = readCoordinate(reader, "presentation line width");
  const tag = reader.u8();
  return Object.freeze({
    fill,
    width,
    dash:
      tag === 0 ? "solid" : tag === 1 ? "dash" : tag === 2 ? "dot" : bad("presentation line dash"),
  });
}

export function writeRect(writer: ArtifactBinaryWriter, rect: PresentationArtifactRect): void {
  const x = coordinate(rect.x, "presentation x");
  const y = coordinate(rect.y, "presentation y");
  const width = coordinate(rect.width, "presentation width");
  const height = coordinate(rect.height, "presentation height");
  if (
    width <= 0 ||
    height <= 0 ||
    Math.abs(x + width) > PRESENTATION_ARTIFACT_MAX_COORDINATE ||
    Math.abs(y + height) > PRESENTATION_ARTIFACT_MAX_COORDINATE
  )
    bad("presentation rectangle");
  writer.i64(x);
  writer.i64(y);
  writer.i64(width);
  writer.i64(height);
}

export function writeSlideSize(
  writer: ArtifactBinaryWriter,
  size: Readonly<{ width: number; height: number }>,
): void {
  const width = coordinate(size.width, "presentation slide width");
  const height = coordinate(size.height, "presentation slide height");
  if (width <= 0 || height <= 0) throw new TypeError("invalid presentation slide size");
  writer.i64(width);
  writer.i64(height);
}

export function readSlideSize(
  reader: ArtifactBinaryReader,
): Readonly<{ width: number; height: number }> {
  const size = Object.freeze({
    width: readCoordinate(reader, "presentation slide width"),
    height: readCoordinate(reader, "presentation slide height"),
  });
  if (size.width <= 0 || size.height <= 0) throw new TypeError("invalid presentation slide size");
  return size;
}

export function readRect(reader: ArtifactBinaryReader): PresentationArtifactRect {
  const rect = Object.freeze({
    x: readCoordinate(reader, "presentation x"),
    y: readCoordinate(reader, "presentation y"),
    width: readCoordinate(reader, "presentation width"),
    height: readCoordinate(reader, "presentation height"),
  });
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    Math.abs(rect.x + rect.width) > PRESENTATION_ARTIFACT_MAX_COORDINATE ||
    Math.abs(rect.y + rect.height) > PRESENTATION_ARTIFACT_MAX_COORDINATE
  )
    bad("presentation rectangle");
  return rect;
}

export function writeTransform(
  writer: ArtifactBinaryWriter,
  transform: PresentationArtifactTransform,
): void {
  if (
    !Number.isInteger(transform.rotation) ||
    transform.rotation < -21_600_000 ||
    transform.rotation > 21_600_000
  )
    bad("presentation rotation");
  writer.i32(transform.rotation);
  writer.bool(transform.flipHorizontal);
  writer.bool(transform.flipVertical);
}

export function readTransform(reader: ArtifactBinaryReader): PresentationArtifactTransform {
  const rotation = reader.i32();
  if (rotation < -21_600_000 || rotation > 21_600_000) bad("presentation rotation");
  return Object.freeze({
    rotation,
    flipHorizontal: reader.bool("presentation boolean"),
    flipVertical: reader.bool("presentation boolean"),
  });
}

export function writeEndpoint(
  writer: ArtifactBinaryWriter,
  endpoint: PresentationArtifactConnectorEndpoint,
): void {
  writeOptionalId(writer, endpoint.nodeId);
  writer.i64(coordinate(endpoint.x, "connector x"));
  writer.i64(coordinate(endpoint.y, "connector y"));
}

export function readEndpoint(reader: ArtifactBinaryReader): PresentationArtifactConnectorEndpoint {
  return Object.freeze({
    nodeId: readOptionalId(reader),
    x: readCoordinate(reader, "connector x"),
    y: readCoordinate(reader, "connector y"),
  });
}

export function writeStringVector(writer: ArtifactBinaryWriter, values: readonly string[]): void {
  writer.count(values.length, PRESENTATION_ARTIFACT_MAX_CHART_POINTS, "presentation chart points");
  for (const value of values) writeString(writer, value, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
}

export function readStringVector(reader: ArtifactBinaryReader): readonly string[] {
  const count = reader.count(PRESENTATION_ARTIFACT_MAX_CHART_POINTS, "presentation chart points");
  const values: string[] = [];
  for (let index = 0; index < count; index += 1)
    values.push(readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES));
  return Object.freeze(values);
}

export function writeNumberVector(writer: ArtifactBinaryWriter, values: readonly number[]): void {
  writer.count(values.length, PRESENTATION_ARTIFACT_MAX_CHART_POINTS, "presentation chart points");
  for (const value of values) writer.f64(value, "presentation chart value");
}

export function readNumberVector(reader: ArtifactBinaryReader): readonly number[] {
  const count = reader.count(
    PRESENTATION_ARTIFACT_MAX_CHART_POINTS,
    "presentation chart points",
    8,
  );
  const values: number[] = [];
  for (let index = 0; index < count; index += 1)
    values.push(reader.f64("presentation chart value"));
  return Object.freeze(values);
}

export function coordinate(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > PRESENTATION_ARTIFACT_MAX_COORDINATE)
    throw new RangeError(`${label} exceeds its bound`);
  return value;
}

export function readCoordinate(reader: ArtifactBinaryReader, label: string): number {
  return coordinate(reader.i64Safe(label), label);
}

export function isAllocatedId(id: string): boolean {
  return (
    /^[0-9a-f]{32}$/u.test(id) &&
    id.slice(0, 16) !== "0000000000000000" &&
    id.slice(16) !== "0000000000000000"
  );
}

export function assertAllocatedId(id: string, label: string): void {
  if (!isAllocatedId(id)) throw new TypeError(`${label} is invalid`);
}

export function bad(label: string): never {
  throw new TypeError(`invalid ${label}`);
}
