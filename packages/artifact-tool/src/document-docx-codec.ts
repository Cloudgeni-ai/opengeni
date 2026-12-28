import { sha256Hex } from "@opengeni/contracts/values";
import type { Document } from "./document";
import {
  DOCX_MEDIA_TYPE,
  type DocumentDocxExportOptions,
  type DocumentDocxImportOptions,
  DocumentFidelityError,
  type DocumentFidelityIssue,
  type DocumentLossPreservationEnvelope,
} from "./document-docx-api";
import { buildDocxStories, toDocxBlock } from "./document-docx-codec/export-blocks";
import { buildDocxContext, numberingConfig } from "./document-docx-codec/export-context";
import { documentFromImportedDocx } from "./document-docx-codec/import-document";
import {
  cloneOpaqueContent,
  hasOpaqueContent,
  normalizeLossPreservationEnvelope,
  opaqueContentIssue,
  sameOpaqueContent,
} from "./document-docx-codec/loss-preservation";
import {
  ownedDocxBytes,
  validateAttachOptions,
  validateExportOptions,
  validateImportOptions,
} from "./document-docx-codec/options";
import { ownedArrayBuffer, ptToTwip } from "./document-docx-codec/values";
import {
  DocxImportError,
  type ImportedDocument,
  hasDefaultFormatting,
  importDocx as importDocxDto,
} from "./document-docx-import";
import { packDocxWithBoundedCompression } from "./document-docx-packer";
import {
  DOCUMENT_LOSS_PRESERVATION,
  documentFidelityReport,
  documentLossPreservationEnvelope,
} from "./document-docx-state";
import { FileBlob } from "./file-blob";
import { modelOfficeSource } from "./office-model-refusal";

export {
  DOCX_MEDIA_TYPE,
  DocumentFidelityError,
  type DocumentDocxExportOptions,
  type DocumentDocxImportOptions,
  type DocumentFidelityIssue,
  type DocumentLossPreservationEnvelope,
} from "./document-docx-api";

export async function exportDocx(
  document: Document,
  options: DocumentDocxExportOptions = {},
): Promise<FileBlob> {
  validateExportOptions(options);
  document.toJSON();
  const envelope = DOCUMENT_LOSS_PRESERVATION.get(document);
  if (envelope && (await documentModelDigest(document)) === envelope.modelDigest) {
    return FileBlob.fromBytes(envelope.sourceBytes.slice(), {
      type: DOCX_MEDIA_TYPE,
      ...(options.fileName ? { name: options.fileName } : {}),
    });
  }
  const blockingIssues = documentFidelityReport(document).filter(
    (issue) => issue.severity === "error",
  );
  if (blockingIssues.length > 0 && options.unsupportedContent !== "discard") {
    throw new DocumentFidelityError(
      'DOCX export would discard opaque OOXML; export again with unsupportedContent: "discard" only after explicit user acknowledgement',
      blockingIssues,
    );
  }
  const docx = await import("docx");
  const context = buildDocxContext(document, docx);
  const evenAndOddHeaderAndFooters = document.evenAndOddHeaders;
  const sections = document.sections.items.map((section, index) => {
    const end = document.sections.items[index + 1]?.startBlockIndex ?? document.blocks.items.length;
    const blocks = document.blocks.items.slice(section.startBlockIndex, end);
    const landscape = section.page.widthPt > section.page.heightPt;
    return {
      properties: {
        page: {
          size: {
            width: ptToTwip(landscape ? section.page.heightPt : section.page.widthPt),
            height: ptToTwip(landscape ? section.page.widthPt : section.page.heightPt),
            orientation: landscape ? docx.PageOrientation.LANDSCAPE : docx.PageOrientation.PORTRAIT,
          },
          margin: {
            top: ptToTwip(section.page.marginTopPt),
            right: ptToTwip(section.page.marginRightPt),
            bottom: ptToTwip(section.page.marginBottomPt),
            left: ptToTwip(section.page.marginLeftPt),
            header: ptToTwip(section.page.headerPt ?? 36),
            footer: ptToTwip(section.page.footerPt ?? 36),
            gutter: ptToTwip(section.page.gutterPt ?? 0),
          },
        },
        titlePage: section.titlePage,
      },
      headers: buildDocxStories(section.headers, section.page, docx, context),
      footers: buildDocxStories(section.footers, section.page, docx, context),
      children: blocks.map((block) => toDocxBlock(block, section.page, docx, context)),
    };
  });
  const file = new docx.Document({
    sections,
    numbering: { config: numberingConfig(docx) },
    comments: { children: context.commentDefinitions },
    features: { trackRevisions: document.trackRevisions },
    evenAndOddHeaderAndFooters,
    creator: "Opengeni",
    lastModifiedBy: "Opengeni",
    revision: document.revision,
  });
  const bytes = await packDocxWithBoundedCompression(file, docx.Packer, [
    {
      path: "docProps/core.xml",
      data: deterministicCoreProperties(document.revision),
    },
  ]);
  return FileBlob.fromBytes(bytes, {
    type: DOCX_MEDIA_TYPE,
    ...(options.fileName ? { name: options.fileName } : {}),
  });
}

export async function importDocx(
  input: FileBlob | Blob | ArrayBuffer,
  options: DocumentDocxImportOptions = {},
): Promise<Document> {
  validateImportOptions(options);
  const sourceBytes = await ownedDocxBytes(input);
  const imported = await importDocxDto(ownedArrayBuffer(sourceBytes), options.limits);
  if (hasOpaqueContent(imported.opaqueContent) && options.unsupportedContent === "error") {
    throw new DocumentFidelityError(
      "The DOCX contains bounded inert OOXML outside the editable document model",
      [opaqueContentIssue(imported.opaqueContent, "error")],
    );
  }
  const namespace = await semanticNamespace(imported);
  const document = modelOfficeSource(
    () => documentFromImportedDocx(imported, namespace),
    (detail) =>
      new DocxImportError(
        "invalid_package",
        `The document contains an invalid or unsupported value${detail}`,
      ),
  );
  if (hasOpaqueContent(imported.opaqueContent)) {
    DOCUMENT_LOSS_PRESERVATION.set(document, {
      sourceBytes,
      sourceDigest: await sha256Hex(sourceBytes),
      importedRevision: document.revision,
      opaqueContent: cloneOpaqueContent(imported.opaqueContent),
      modelDigest: await documentModelDigest(document),
    });
  }
  return document;
}

export function fidelityReport(document: Document): readonly DocumentFidelityIssue[] {
  document.toJSON();
  return documentFidelityReport(document);
}

export function lossPreservationEnvelope(
  document: Document,
): DocumentLossPreservationEnvelope | null {
  document.toJSON();
  return documentLossPreservationEnvelope(document);
}

export async function attachLossPreservationEnvelope(
  document: Document,
  envelope: DocumentLossPreservationEnvelope,
  options: Pick<DocumentDocxImportOptions, "limits"> = {},
): Promise<void> {
  document.toJSON();
  validateAttachOptions(options);
  const normalized = normalizeLossPreservationEnvelope(envelope);
  if (normalized.sourceDigest !== (await sha256Hex(normalized.sourceBytes))) {
    throw new DocxImportError(
      "invalid_package",
      "DOCX loss-preservation source digest does not match its bytes",
    );
  }
  const imported = await importDocxDto(ownedArrayBuffer(normalized.sourceBytes), options.limits);
  if (!sameOpaqueContent(imported.opaqueContent, normalized.opaqueContent)) {
    throw new DocxImportError(
      "invalid_package",
      "DOCX loss-preservation metadata does not match its source package",
    );
  }
  const projected = documentFromImportedDocx(imported, await semanticNamespace(imported));
  const projectedDigest = await documentModelDigest(projected);
  const documentDigest = await documentModelDigest(document);
  if (projectedDigest !== normalized.modelDigest || documentDigest !== normalized.modelDigest) {
    throw new DocxImportError(
      "invalid_package",
      "DOCX loss-preservation envelope belongs to a different document snapshot",
    );
  }
  DOCUMENT_LOSS_PRESERVATION.set(document, {
    sourceBytes: normalized.sourceBytes,
    sourceDigest: normalized.sourceDigest,
    importedRevision: document.revision,
    opaqueContent: normalized.opaqueContent,
    modelDigest: normalized.modelDigest,
  });
}

function deterministicCoreProperties(revision: number): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    "<dc:creator>Opengeni</dc:creator><cp:lastModifiedBy>Opengeni</cp:lastModifiedBy>" +
    `<cp:revision>${revision}</cp:revision></cp:coreProperties>`
  );
}

async function documentModelDigest(document: Document): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(document.toJSON())));
}

async function semanticNamespace(value: ImportedDocument): Promise<string> {
  const { opaqueContent: _opaqueContent, ...semanticValue } = value;
  const { docDefaults } = value;
  // The fonts of single scripts and settings the model cannot hold are left out
  // so that block ids stay what they were before the importer read them. Why a
  // definition is unsupported is not part of the document.
  const ignored = new Set(["scriptFonts", "strictFonts", "unsupported", "dropped"]);
  const canonicalBytes = new TextEncoder().encode(
    JSON.stringify(semanticValue, (key, entry: unknown) =>
      ignored.has(key) ||
      (key === "docDefaults" && entry === docDefaults && !hasDefaultFormatting(docDefaults))
        ? undefined
        : entry,
    ),
  );
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", canonicalBytes));
  return [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
