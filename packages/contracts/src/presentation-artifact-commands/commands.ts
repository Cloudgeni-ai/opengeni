import {
  ArtifactBinaryReader,
  ArtifactBinaryWriter,
  decodeCountedEnvelope,
  encodeCountedEnvelope,
} from "../editable-artifact-binary";
import {
  COMMAND_MAGIC,
  PRESENTATION_ARTIFACT_COMMAND_MAX_BYTES,
  PRESENTATION_ARTIFACT_COMMAND_MAX_COMMANDS,
  PRESENTATION_ARTIFACT_MAX_NAME_BYTES,
} from "./constants";
import { readNewNode, readNodeKind, writeNewNode, writeNodeKind } from "./nodes";
import { readRichText, writeRichText } from "./rich-text";
import type { PresentationArtifactCommand, PresentationArtifactCommandBatch } from "./types";
import {
  readFill,
  readId,
  readOptionalId,
  readOwner,
  readRect,
  readSlideSize,
  readString,
  readTransform,
  writeFill,
  writeId,
  writeOptionalId,
  writeOwner,
  writeRect,
  writeSlideSize,
  writeString,
  writeTransform,
} from "./values";
import { equalBytes } from "../values";

export function encodePresentationArtifactCommandBatch(
  input: PresentationArtifactCommandBatch,
): Uint8Array {
  if (input?.version !== 1 || !Array.isArray(input.commands))
    throw new TypeError("presentation command batch is invalid");
  if (input.commands.length > PRESENTATION_ARTIFACT_COMMAND_MAX_COMMANDS)
    throw new RangeError("presentation command count exceeds its limit");
  const payload = new ArtifactBinaryWriter(PRESENTATION_ARTIFACT_COMMAND_MAX_BYTES - 32);
  for (const command of input.commands) writeCommand(payload, command);
  return encodeCountedEnvelope(
    COMMAND_MAGIC,
    1,
    input.commands.length,
    payload.finish(),
    PRESENTATION_ARTIFACT_COMMAND_MAX_BYTES,
  );
}

export function decodePresentationArtifactCommandBatch(
  bytes: Uint8Array,
): PresentationArtifactCommandBatch {
  const envelope = decodeCountedEnvelope(
    bytes,
    COMMAND_MAGIC,
    1,
    PRESENTATION_ARTIFACT_COMMAND_MAX_BYTES,
    PRESENTATION_ARTIFACT_COMMAND_MAX_COMMANDS,
  );
  const reader = new ArtifactBinaryReader(envelope.payload);
  const commands: PresentationArtifactCommand[] = [];
  for (let index = 0; index < envelope.count; index += 1) commands.push(readCommand(reader));
  reader.done("presentation command payload contains trailing bytes");
  return Object.freeze({ version: 1, commands: Object.freeze(commands) });
}

export function assertCanonicalPresentationArtifactCommandBytes(bytes: Uint8Array): void {
  if (
    !equalBytes(
      bytes,
      encodePresentationArtifactCommandBatch(decodePresentationArtifactCommandBatch(bytes)),
    )
  ) {
    throw new TypeError("presentation command batch is not canonically encoded");
  }
}

function writeCommand(writer: ArtifactBinaryWriter, command: PresentationArtifactCommand): void {
  switch (command.kind) {
    case "master.create":
      writer.u8(0);
      writeId(writer, command.id);
      writeString(writer, command.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      writeFill(writer, command.background);
      return;
    case "layout.create":
      writer.u8(1);
      writeId(writer, command.id);
      writeString(writer, command.name, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      writeOptionalId(writer, command.masterId);
      writeFill(writer, command.background);
      return;
    case "slide.create":
      writer.u8(2);
      writeId(writer, command.id);
      writer.u32(command.index);
      writeString(writer, command.title, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      writeOptionalId(writer, command.layoutId);
      writeFill(writer, command.background);
      return;
    case "master.delete":
      writer.u8(3);
      writeId(writer, command.id);
      return;
    case "layout.delete":
      writer.u8(4);
      writeId(writer, command.id);
      return;
    case "slide.delete":
      writer.u8(5);
      writeId(writer, command.id);
      return;
    case "slide.title.set":
      writer.u8(6);
      writeId(writer, command.id);
      writeString(writer, command.title, PRESENTATION_ARTIFACT_MAX_NAME_BYTES);
      return;
    case "slide.layout.set":
      writer.u8(7);
      writeId(writer, command.id);
      writeOptionalId(writer, command.layoutId);
      return;
    case "slide.notes.set":
      writer.u8(8);
      writeId(writer, command.id);
      writeRichText(writer, command.notes);
      return;
    case "node.insert":
      writer.u8(9);
      writeOwner(writer, command.owner);
      writeOptionalId(writer, command.parentId);
      writer.u32(command.index);
      writeNewNode(writer, command.node);
      return;
    case "node.delete":
      writer.u8(10);
      writeId(writer, command.id);
      return;
    case "node.move":
      writer.u8(11);
      writeId(writer, command.id);
      writeOptionalId(writer, command.newParentId);
      writer.u32(command.index);
      return;
    case "node.bounds.set":
      writer.u8(12);
      writeId(writer, command.id);
      writeRect(writer, command.bounds);
      return;
    case "node.transform.set":
      writer.u8(13);
      writeId(writer, command.id);
      writeTransform(writer, command.transform);
      return;
    case "node.content.set":
      writer.u8(14);
      writeId(writer, command.id);
      writeNodeKind(writer, command.content);
      return;
    case "presentation.size.set":
      writer.u8(15);
      writeSlideSize(writer, command.size);
      return;
    default:
      throw new TypeError("invalid presentation command kind");
  }
}

function readCommand(reader: ArtifactBinaryReader): PresentationArtifactCommand {
  switch (reader.u8()) {
    case 0:
      return Object.freeze({
        kind: "master.create",
        id: readId(reader),
        name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
        background: readFill(reader),
      });
    case 1:
      return Object.freeze({
        kind: "layout.create",
        id: readId(reader),
        name: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
        masterId: readOptionalId(reader),
        background: readFill(reader),
      });
    case 2:
      return Object.freeze({
        kind: "slide.create",
        id: readId(reader),
        index: reader.u32(),
        title: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
        layoutId: readOptionalId(reader),
        background: readFill(reader),
      });
    case 3:
      return Object.freeze({ kind: "master.delete", id: readId(reader) });
    case 4:
      return Object.freeze({ kind: "layout.delete", id: readId(reader) });
    case 5:
      return Object.freeze({ kind: "slide.delete", id: readId(reader) });
    case 6:
      return Object.freeze({
        kind: "slide.title.set",
        id: readId(reader),
        title: readString(reader, PRESENTATION_ARTIFACT_MAX_NAME_BYTES),
      });
    case 7:
      return Object.freeze({
        kind: "slide.layout.set",
        id: readId(reader),
        layoutId: readOptionalId(reader),
      });
    case 8:
      return Object.freeze({
        kind: "slide.notes.set",
        id: readId(reader),
        notes: readRichText(reader),
      });
    case 9:
      return Object.freeze({
        kind: "node.insert",
        owner: readOwner(reader),
        parentId: readOptionalId(reader),
        index: reader.u32(),
        node: readNewNode(reader),
      });
    case 10:
      return Object.freeze({ kind: "node.delete", id: readId(reader) });
    case 11:
      return Object.freeze({
        kind: "node.move",
        id: readId(reader),
        newParentId: readOptionalId(reader),
        index: reader.u32(),
      });
    case 12:
      return Object.freeze({
        kind: "node.bounds.set",
        id: readId(reader),
        bounds: readRect(reader),
      });
    case 13:
      return Object.freeze({
        kind: "node.transform.set",
        id: readId(reader),
        transform: readTransform(reader),
      });
    case 14:
      return Object.freeze({
        kind: "node.content.set",
        id: readId(reader),
        content: readNodeKind(reader),
      });
    case 15:
      return Object.freeze({
        kind: "presentation.size.set",
        size: readSlideSize(reader),
      });
    default:
      throw new TypeError("invalid presentation command tag");
  }
}
