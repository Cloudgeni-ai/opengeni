import {
  type ArtifactBinaryReader,
  type ArtifactBinaryWriter,
  strictUtf8,
} from "../editable-artifact-binary";
import {
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
  PRESENTATION_ARTIFACT_MAX_TEXT_BYTES,
  PRESENTATION_ARTIFACT_MAX_TEXT_PARAGRAPHS,
  PRESENTATION_ARTIFACT_MAX_TEXT_RUNS,
} from "./constants";
import type {
  PresentationArtifactRichText,
  PresentationArtifactTextParagraph,
  PresentationArtifactTextRun,
  PresentationArtifactTextStyle,
} from "./types";
import { bad, readString, writeString } from "./values";

export function writeRichText(
  writer: ArtifactBinaryWriter,
  text: PresentationArtifactRichText,
): void {
  writer.u8(
    text.verticalAlignment === "top"
      ? 0
      : text.verticalAlignment === "middle"
        ? 1
        : text.verticalAlignment === "bottom"
          ? 2
          : bad("vertical alignment"),
  );
  writer.count(
    text.paragraphs.length,
    PRESENTATION_ARTIFACT_MAX_TEXT_PARAGRAPHS,
    "presentation paragraphs",
  );
  let totalRuns = 0;
  let totalBytes = 0;
  for (const paragraph of text.paragraphs) {
    writer.u8(
      paragraph.alignment === "left"
        ? 0
        : paragraph.alignment === "center"
          ? 1
          : paragraph.alignment === "right"
            ? 2
            : paragraph.alignment === "justify"
              ? 3
              : bad("horizontal alignment"),
    );
    totalRuns += paragraph.runs.length;
    if (totalRuns > PRESENTATION_ARTIFACT_MAX_TEXT_RUNS)
      throw new RangeError("presentation text runs exceed their limit");
    writer.count(
      paragraph.runs.length,
      PRESENTATION_ARTIFACT_MAX_TEXT_RUNS,
      "presentation text runs",
    );
    for (const run of paragraph.runs) {
      const bytes = strictUtf8(run.text, "presentation text");
      totalBytes += bytes.byteLength;
      if (totalBytes > PRESENTATION_ARTIFACT_MAX_TEXT_BYTES)
        throw new RangeError("presentation text exceeds its byte limit");
      writer.u32(bytes.byteLength);
      writer.bytes(bytes);
      writeTextStyle(writer, run.style);
    }
  }
}

export function readRichText(reader: ArtifactBinaryReader): PresentationArtifactRichText {
  const verticalTag = reader.u8();
  const verticalAlignment =
    verticalTag === 0
      ? "top"
      : verticalTag === 1
        ? "middle"
        : verticalTag === 2
          ? "bottom"
          : bad("vertical alignment");
  const count = reader.count(PRESENTATION_ARTIFACT_MAX_TEXT_PARAGRAPHS, "presentation paragraphs");
  const paragraphs: PresentationArtifactTextParagraph[] = [];
  let totalRuns = 0;
  let totalBytes = 0;
  for (let index = 0; index < count; index += 1) {
    const alignmentTag = reader.u8();
    const alignment =
      alignmentTag === 0
        ? "left"
        : alignmentTag === 1
          ? "center"
          : alignmentTag === 2
            ? "right"
            : alignmentTag === 3
              ? "justify"
              : bad("horizontal alignment");
    const runCount = reader.count(PRESENTATION_ARTIFACT_MAX_TEXT_RUNS, "presentation text runs");
    totalRuns += runCount;
    if (totalRuns > PRESENTATION_ARTIFACT_MAX_TEXT_RUNS)
      throw new RangeError("presentation text runs exceed their limit");
    const runs: PresentationArtifactTextRun[] = [];
    for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
      const text = readString(reader, PRESENTATION_ARTIFACT_MAX_TEXT_BYTES);
      totalBytes += strictUtf8(text, "presentation text").byteLength;
      if (totalBytes > PRESENTATION_ARTIFACT_MAX_TEXT_BYTES)
        throw new RangeError("presentation text exceeds its byte limit");
      runs.push(Object.freeze({ text, style: readTextStyle(reader) }));
    }
    paragraphs.push(Object.freeze({ runs: Object.freeze(runs), alignment }));
  }
  return Object.freeze({ paragraphs: Object.freeze(paragraphs), verticalAlignment });
}

function writeTextStyle(writer: ArtifactBinaryWriter, style: PresentationArtifactTextStyle): void {
  writeString(writer, style.fontFamily, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
  writer.u32(style.fontSizeCentipoints);
  writer.u32(style.color);
  writer.bool(style.bold);
  writer.bool(style.italic);
  writer.bool(style.underline);
  writer.bool(style.language !== null);
  if (style.language !== null) writeString(writer, style.language, 128);
}

function readTextStyle(reader: ArtifactBinaryReader): PresentationArtifactTextStyle {
  return Object.freeze({
    fontFamily: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
    fontSizeCentipoints: reader.u32(),
    color: reader.u32(),
    bold: reader.bool("presentation boolean"),
    italic: reader.bool("presentation boolean"),
    underline: reader.bool("presentation boolean"),
    language: reader.bool("optional presentation language") ? readString(reader, 128) : null,
  });
}
