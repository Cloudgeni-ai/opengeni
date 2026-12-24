import { parseBoundedZip } from "./bounded-zip";
import type { FileBlob } from "./file-blob";
import { modelOfficeSource } from "./office-model-refusal";
import {
  Presentation,
  PresentationFidelityError,
  type PresentationLayout,
  type PresentationMaster,
} from "./presentation";
import { PPTX_MEDIA_TYPE, type PresentationPptxImportOptions } from "./presentation-pptx-api";
import {
  type ImportContext,
  OFFICE_RELATIONSHIP_BASE,
  deduplicateIssues,
  pptxSecurity,
  pptxZipFailure,
  resolveLimits,
  toBytes,
} from "./presentation-pptx-import/context";
import { preflightPackage, readXml, relationshipsFor } from "./presentation-pptx-import/package";
import { importMastersAndLayouts, importSlides } from "./presentation-pptx-import/scene";
import { DEFAULT_THEME_COLORS, parseThemeColors } from "./presentation-pptx-import/theme";
import {
  PRESENTATION_NAMESPACE,
  byRelationshipId,
  positiveEmu,
  requireRoot,
  requiredAttribute,
  requiredChild,
} from "./presentation-pptx-import/xml-values";
import { setPresentationLossState } from "./presentation-pptx-state";
import type { PptxXmlElement } from "./presentation-pptx-xml";

export { DEFAULT_PPTX_IMPORT_LIMITS } from "./presentation-pptx-import/context";

export async function importPresentationPptx(
  input: FileBlob | Blob | ArrayBuffer | Uint8Array,
  options: PresentationPptxImportOptions = {},
): Promise<Presentation> {
  const limits = resolveLimits(options.limits);
  const bytes = await toBytes(input);
  if (bytes.byteLength === 0 || bytes.byteLength > limits.compressedBytes) {
    throw pptxSecurity(
      bytes.byteLength === 0 ? "PPTX input is empty" : "PPTX exceeds its compressed byte limit",
      bytes.byteLength === 0 ? "invalid-package" : "limit-exceeded",
    );
  }
  const directory = parseBoundedZip(
    bytes,
    {
      entries: limits.entries,
      compressedEntryBytes: limits.compressedBytes,
      expandedEntryBytes: limits.entryBytes,
      expandedBytes: limits.expandedBytes,
      compressionRatio: limits.compressionRatio,
      compressionRatioThreshold: 1_048_576,
    },
    pptxZipFailure,
  );
  const entries = new Map(directory.map((entry) => [entry.name, entry]));
  const context: ImportContext = {
    bytes,
    limits,
    entries,
    xmlBudget: { limits, totalBytes: 0, totalNodes: 0 },
    xmlCache: new Map(),
    xmlNodeCounts: new Map(),
    projectedParts: new Set(),
    bytesCache: new Map(),
    relationshipsCache: new Map(),
    issues: [],
    unsupportedParts: new Set(),
    elements: 0,
    textCharacters: 0,
    imageBytes: 0,
    chartPoints: 0,
    chartSeries: 0,
    relationships: 0,
    nestedExpandedBytes: 0,
    nestedEntries: 0,
    retainedBytes: bytes.byteLength,
    themeColors: DEFAULT_THEME_COLORS,
    layoutPlaceholders: new Map(),
  };

  await preflightPackage(context);
  const rootRelationships = relationshipsFor(context, "");
  const officeDocuments = rootRelationships.filter(
    (relationship) => relationship.type === `${OFFICE_RELATIONSHIP_BASE}officeDocument`,
  );
  if (officeDocuments.length !== 1 || officeDocuments[0]?.partName !== "ppt/presentation.xml") {
    throw pptxSecurity(
      "PPTX must contain exactly one canonical ppt/presentation.xml office document",
      "invalid-package",
      "_rels/.rels",
    );
  }
  const presentationRoot = readXml(context, "ppt/presentation.xml");
  requireRoot(presentationRoot, "presentation", PRESENTATION_NAMESPACE, "ppt/presentation.xml");
  const presentationRelationships = relationshipsFor(context, "ppt/presentation.xml");
  const presentationRelationshipById = byRelationshipId(presentationRelationships);
  const slideSize = parseSlideSize(presentationRoot);

  const themeRelationship = presentationRelationships.find(
    (relationship) => relationship.type === `${OFFICE_RELATIONSHIP_BASE}theme`,
  );
  if (themeRelationship) {
    context.themeColors = parseThemeColors(
      readXml(context, themeRelationship.partName),
      themeRelationship.partName,
    );
  }

  const presentation = modelOfficeSource(
    () => {
      const model = Presentation.create({ slideSize });
      const masterByPart = new Map<string, PresentationMaster>();
      const layoutByPart = new Map<string, PresentationLayout>();
      importMastersAndLayouts(
        context,
        model,
        presentationRoot,
        presentationRelationshipById,
        masterByPart,
        layoutByPart,
      );
      importSlides(context, model, presentationRoot, presentationRelationshipById, layoutByPart);
      return model;
    },
    (detail) =>
      pptxSecurity(
        `The presentation contains an invalid or unsupported value${detail}`,
        "invalid-package",
      ),
  );

  const deduplicatedIssues = deduplicateIssues(context.issues);
  if (options.unsupportedContent === "error" && deduplicatedIssues.length > 0) {
    throw new PresentationFidelityError(
      "PPTX contains inert content that the editable presentation model cannot regenerate exactly",
      deduplicatedIssues,
    );
  }
  const { presentationModelDigest, sha256Hex } = await import("./presentation-pptx-state-digest");
  setPresentationLossState(presentation, {
    version: 1,
    mediaType: PPTX_MEDIA_TYPE,
    sourceBytes: bytes,
    sourceDigest: await sha256Hex(bytes),
    unsupportedParts: [...context.unsupportedParts].sort(),
    modelDigest: await presentationModelDigest(presentation),
  });
  return presentation;
}

function parseSlideSize(root: PptxXmlElement): { width: number; height: number } {
  const size = requiredChild(root, "sldSz", "ppt/presentation.xml");
  return {
    width: positiveEmu(
      requiredAttribute(size, "cx", "ppt/presentation.xml"),
      "ppt/presentation.xml",
    ),
    height: positiveEmu(
      requiredAttribute(size, "cy", "ppt/presentation.xml"),
      "ppt/presentation.xml",
    ),
  };
}
