import type { BoundedZipEntry, BoundedZipFailure } from "../bounded-zip";
import type { FileBlob } from "../file-blob";
import type { PresentationGroupChildConfig } from "../presentation";
import {
  type PresentationFidelityIssue,
  type PresentationPptxImportLimits,
  PresentationSecurityError,
} from "../presentation-pptx-api";
import type { PptxXmlBudget, PptxXmlElement } from "../presentation-pptx-xml";
import type { PlaceholderTable } from "./placeholders";

export const OFFICE_RELATIONSHIP_BASE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";

export const PACKAGE_RELATIONSHIP_BASE =
  "http://schemas.openxmlformats.org/package/2006/relationships/";

export const DEFAULT_PPTX_IMPORT_LIMITS: PresentationPptxImportLimits = Object.freeze({
  compressedBytes: 128 * 1024 * 1024,
  expandedBytes: 256 * 1024 * 1024,
  entryBytes: 64 * 1024 * 1024,
  entries: 30_000,
  compressionRatio: 100,
  totalXmlBytes: 32 * 1024 * 1024,
  xmlBytes: 8 * 1024 * 1024,
  xmlDepth: 192,
  xmlNodes: 2_000_000,
  xmlAttributesPerElement: 512,
  relationshipsPerPart: 8_192,
  relationships: 50_000,
  slides: 10_000,
  elements: 1_000_000,
  textCharacters: 16_000_000,
  imageBytes: 128 * 1024 * 1024,
  chartPoints: 5_000_000,
  nestedPackageBytes: 32 * 1024 * 1024,
  nestedExpandedBytes: 64 * 1024 * 1024,
  nestedEntries: 20_000,
  retainedBytes: 256 * 1024 * 1024,
});

/** The same total that spreadsheets allow. */
export const MAX_CHART_SERIES = 100_000;

export type Relationship = {
  id: string;
  type: string;
  target: string;
  sourcePart: string;
  partName: string;
};

export type ImportContext = {
  bytes: Uint8Array;
  limits: PresentationPptxImportLimits;
  entries: ReadonlyMap<string, BoundedZipEntry>;
  xmlBudget: PptxXmlBudget;
  xmlCache: Map<string, PptxXmlElement>;
  xmlNodeCounts: Map<string, number>;
  /** Parts already turned into content once; see `readSharedXml`. */
  projectedParts: Set<string>;
  bytesCache: Map<string, Uint8Array>;
  relationshipsCache: Map<string, readonly Relationship[]>;
  issues: PresentationFidelityIssue[];
  unsupportedParts: Set<string>;
  elements: number;
  textCharacters: number;
  imageBytes: number;
  chartPoints: number;
  chartSeries: number;
  relationships: number;
  nestedExpandedBytes: number;
  nestedEntries: number;
  retainedBytes: number;
  themeColors: ReadonlyMap<string, string>;
  /** Placeholders by layout part, for the slides that use it. */
  layoutPlaceholders: Map<string, PlaceholderTable>;
};

export type Transform = {
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
};

export type ParsedElement = PresentationGroupChildConfig & { placeholderType?: string };

export function resolveLimits(
  requested: Partial<PresentationPptxImportLimits> | undefined,
): PresentationPptxImportLimits {
  const limits = { ...DEFAULT_PPTX_IMPORT_LIMITS, ...requested };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw pptxSecurity(`Invalid PPTX import limit: ${name}`, "limit-exceeded");
    }
    const maximum = DEFAULT_PPTX_IMPORT_LIMITS[name as keyof PresentationPptxImportLimits];
    if (value > maximum) {
      throw pptxSecurity(
        `PPTX import limit ${name} may only tighten the production maximum`,
        "limit-exceeded",
      );
    }
  }
  return limits;
}

export async function toBytes(
  input: FileBlob | Blob | ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input.slice();
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  throw pptxSecurity("PPTX input must be a Blob, ArrayBuffer, or Uint8Array", "invalid-package");
}

export function consumeElement(context: ImportContext, partName: string): void {
  context.elements += 1;
  if (context.elements > context.limits.elements) {
    throw pptxSecurity("PPTX exceeds its element limit", "limit-exceeded", partName);
  }
}

export function consumeText(context: ImportContext, characters: number, partName: string): void {
  context.textCharacters += characters;
  if (context.textCharacters > context.limits.textCharacters) {
    throw pptxSecurity("PPTX exceeds its text character limit", "limit-exceeded", partName);
  }
}

export function addUnsupported(
  context: ImportContext,
  feature: PresentationFidelityIssue["feature"],
  partName: string,
  code: PresentationFidelityIssue["code"] = "content-preserved-in-source",
): void {
  context.unsupportedParts.add(partName);
  context.issues.push({
    code,
    severity: code === "content-will-be-discarded" ? "error" : "warning",
    feature,
    message:
      code === "style-approximated"
        ? `${feature} styling is represented by the closest editable model style`
        : `${feature} content is retained in the validated source package but is not editable`,
    parts: [partName],
  });
}

export function fidelityIssue(
  feature: PresentationFidelityIssue["feature"],
  parts: readonly string[],
): PresentationFidelityIssue {
  return {
    code: "content-preserved-in-source",
    severity: "warning",
    feature,
    message: `${feature} content is retained in the validated source package but is not editable`,
    parts,
  };
}

export function deduplicateIssues(
  issues: readonly PresentationFidelityIssue[],
): PresentationFidelityIssue[] {
  const result = new Map<string, PresentationFidelityIssue>();
  for (const issue of issues) {
    const key = `${issue.code}\0${issue.feature}\0${(issue.parts ?? []).join("\0")}`;
    result.set(key, issue);
  }
  return [...result.values()];
}

export function pptxSecurity(
  message: string,
  code: PresentationSecurityError["code"],
  entryName?: string,
): PresentationSecurityError {
  return new PresentationSecurityError(
    entryName ? `${message}: ${entryName}` : message,
    code,
    entryName,
  );
}

export function pptxZipFailure(
  kind: Parameters<BoundedZipFailure>[0],
  message: string,
  entryName?: string,
): never {
  throw pptxSecurity(
    message,
    kind === "limit"
      ? "limit-exceeded"
      : kind === "encrypted"
        ? "encrypted-content"
        : "invalid-package",
    entryName,
  );
}
