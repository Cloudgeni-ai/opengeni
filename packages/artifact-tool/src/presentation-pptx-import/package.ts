import {
  type BoundedZipEntry,
  inflateBoundedZipEntry,
  parseBoundedZip,
  verifyBoundedZipEntry,
} from "../bounded-zip";
import {
  type PptxXmlElement,
  parsePptxXmlPart,
  pptxXmlAttribute,
  pptxXmlChildren,
  pptxXmlDescendants,
} from "../presentation-pptx-xml";
import {
  type ImportContext,
  OFFICE_RELATIONSHIP_BASE,
  PACKAGE_RELATIONSHIP_BASE,
  type Relationship,
  fidelityIssue,
  pptxSecurity,
  pptxZipFailure,
} from "./context";
import {
  CONTENT_TYPES_NAMESPACE,
  PRESENTATION_MAIN_TYPE,
  RELATIONSHIPS_NAMESPACE,
  requireRoot,
  requiredAttribute,
} from "./xml-values";

export async function preflightPackage(context: ImportContext): Promise<void> {
  if (!context.entries.has("[Content_Types].xml") || !context.entries.has("_rels/.rels")) {
    throw pptxSecurity("PPTX is missing required OPC package parts", "invalid-package");
  }
  for (const entry of context.entries.values()) rejectActiveEntry(entry.name, entry.directory);
  for (const entry of context.entries.values()) {
    if (entry.directory) continue;
    if (isXmlPart(entry.name)) {
      const xmlBytes = await inflateBoundedZipEntry(
        context.bytes,
        entry,
        context.limits.entryBytes,
        pptxZipFailure,
      );
      reserveRetained(context, xmlBytes.byteLength * 3, entry.name);
      context.bytesCache.set(entry.name, xmlBytes);
      readXml(context, entry.name);
    } else if (isRasterMediaPart(entry.name)) {
      const imageBytes = await inflateBoundedZipEntry(
        context.bytes,
        entry,
        context.limits.entryBytes,
        pptxZipFailure,
      );
      reserveRetained(context, imageBytes.byteLength, entry.name);
      context.bytesCache.set(entry.name, imageBytes);
    } else if (/^ppt\/embeddings\/.*\.xlsx$/i.test(entry.name)) {
      const nestedBytes = await inflateBoundedZipEntry(
        context.bytes,
        entry,
        context.limits.nestedPackageBytes,
        pptxZipFailure,
      );
      await preflightEmbeddedXlsx(context, entry, nestedBytes);
    } else {
      await verifyBoundedZipEntry(context.bytes, entry, context.limits.entryBytes, pptxZipFailure);
    }
  }
  validateContentTypes(context);
  for (const entry of context.entries.values()) {
    if (!entry.name.endsWith(".rels")) continue;
    relationshipsForPart(context, entry.name);
  }
  validateRelationshipTargets(context);
  classifySourceOnlyParts(context);
}

function isXmlPart(name: string): boolean {
  return name === "[Content_Types].xml" || /(?:\.xml|\.rels)$/i.test(name);
}

export function readXml(context: ImportContext, partName: string): PptxXmlElement {
  const cached = context.xmlCache.get(partName);
  if (cached) return cached;
  const bytes = readPartBytes(context, partName);
  const nodesBefore = context.xmlBudget.totalNodes;
  const parsed = parsePptxXmlPart(bytes, partName, context.xmlBudget);
  context.xmlNodeCounts.set(partName, context.xmlBudget.totalNodes - nodesBefore);
  context.xmlCache.set(partName, parsed);
  context.bytesCache.delete(partName);
  return parsed;
}

/**
 * Reads a part that several others can show, such as a chart or a notes page. Its content is
 * built again for each of them, so every use after the first counts toward the node limit.
 */
export function readSharedXml(context: ImportContext, partName: string): PptxXmlElement {
  const root = readXml(context, partName);
  if (context.projectedParts.has(partName)) {
    context.xmlBudget.totalNodes += context.xmlNodeCounts.get(partName) ?? 0;
    if (context.xmlBudget.totalNodes > context.limits.xmlNodes) {
      throw pptxSecurity("PPTX exceeds its XML node limit", "limit-exceeded", partName);
    }
  }
  context.projectedParts.add(partName);
  return root;
}

export function readPartBytes(context: ImportContext, partName: string): Uint8Array {
  const cached = context.bytesCache.get(partName);
  if (cached) return cached;
  const entry = context.entries.get(partName);
  if (!entry || entry.directory) {
    throw pptxSecurity("Required PPTX part is missing", "invalid-package", partName);
  }
  // XML is inflated synchronously by preflight before projection; cached access is sync.
  throw pptxSecurity(
    "PPTX part was not inflated during bounded preflight",
    "invalid-package",
    partName,
  );
}

function validateContentTypes(context: ImportContext): void {
  const root = readXml(context, "[Content_Types].xml");
  requireRoot(root, "Types", CONTENT_TYPES_NAMESPACE, "[Content_Types].xml");
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const child of pptxXmlChildren(root)) {
    if (child.localName === "Default") {
      const extension = requiredAttribute(child, "Extension", "[Content_Types].xml").toLowerCase();
      const contentType = requiredAttribute(child, "ContentType", "[Content_Types].xml");
      if (defaults.has(extension)) {
        throw pptxSecurity(
          "Duplicate OPC content-type extension",
          "invalid-package",
          "[Content_Types].xml",
        );
      }
      defaults.set(extension, contentType);
      if (!KNOWN_DEFAULT_CONTENT_TYPES.has(`${extension}\0${contentType}`)) {
        markSourceOnly(context, ["[Content_Types].xml"]);
      }
    } else if (child.localName === "Override") {
      const name = requiredAttribute(child, "PartName", "[Content_Types].xml");
      if (!name.startsWith("/") || name.includes("\\") || name.includes("..")) {
        throw pptxSecurity(
          "Unsafe OPC content-type part name",
          "invalid-package",
          "[Content_Types].xml",
        );
      }
      const normalized = name.slice(1);
      const contentType = requiredAttribute(child, "ContentType", "[Content_Types].xml");
      if (overrides.has(normalized.toLowerCase())) {
        throw pptxSecurity("Duplicate OPC content-type override", "invalid-package", normalized);
      }
      overrides.set(normalized.toLowerCase(), contentType);
      if (!isKnownPptxPart(normalized)) {
        markSourceOnly(context, ["[Content_Types].xml", normalized]);
      }
    } else {
      throw pptxSecurity(
        "Unknown OPC content-type declaration",
        "invalid-package",
        "[Content_Types].xml",
      );
    }
  }
  const presentationType = overrides.get("ppt/presentation.xml");
  if (presentationType !== PRESENTATION_MAIN_TYPE) {
    throw pptxSecurity(
      presentationType?.includes("macroEnabled")
        ? "Macro-enabled presentations are forbidden"
        : "ppt/presentation.xml has the wrong content type",
      presentationType?.includes("macroEnabled") ? "active-content" : "invalid-package",
      "[Content_Types].xml",
    );
  }
  for (const entry of context.entries.values()) {
    if (entry.directory || entry.name === "[Content_Types].xml") continue;
    const extension = entry.name.includes(".")
      ? entry.name.slice(entry.name.lastIndexOf(".") + 1).toLowerCase()
      : "";
    const contentType = overrides.get(entry.name.toLowerCase()) ?? defaults.get(extension);
    if (!contentType) {
      throw pptxSecurity("OPC package part lacks a content type", "invalid-package", entry.name);
    }
    if (isActiveContentType(contentType)) {
      throw pptxSecurity("Active OPC content type is forbidden", "active-content", entry.name);
    }
  }
}

export function relationshipsFor(
  context: ImportContext,
  sourcePart: string,
): readonly Relationship[] {
  return relationshipsForPart(context, relationshipPartName(sourcePart));
}

function relationshipsForPart(
  context: ImportContext,
  relationshipsPart: string,
): readonly Relationship[] {
  const cached = context.relationshipsCache.get(relationshipsPart);
  if (cached) return cached;
  if (!context.entries.has(relationshipsPart)) {
    if (relationshipsPart === "_rels/.rels") {
      throw pptxSecurity(
        "OPC root relationships are missing",
        "invalid-package",
        relationshipsPart,
      );
    }
    context.relationshipsCache.set(relationshipsPart, []);
    return [];
  }
  const root = readXml(context, relationshipsPart);
  requireRoot(root, "Relationships", RELATIONSHIPS_NAMESPACE, relationshipsPart);
  const sourcePart = relationshipSourcePart(relationshipsPart);
  const relationships: Relationship[] = [];
  const ids = new Set<string>();
  for (const child of pptxXmlChildren(root)) {
    if (child.localName !== "Relationship" || pptxXmlChildren(child).length > 0) {
      throw pptxSecurity("Invalid OPC relationship element", "invalid-package", relationshipsPart);
    }
    if (relationships.length >= context.limits.relationshipsPerPart) {
      throw pptxSecurity(
        "Relationship part exceeds its relationship limit",
        "limit-exceeded",
        relationshipsPart,
      );
    }
    const id = requiredAttribute(child, "Id", relationshipsPart);
    const type = requiredAttribute(child, "Type", relationshipsPart);
    const target = requiredAttribute(child, "Target", relationshipsPart);
    if (id.length > 512 || type.length > 2_048 || target.length > 4_096 || ids.has(id)) {
      throw pptxSecurity(
        "Duplicate or oversized OPC relationship",
        "invalid-package",
        relationshipsPart,
      );
    }
    ids.add(id);
    const targetMode = pptxXmlAttribute(child, "TargetMode") ?? "Internal";
    if (targetMode !== "Internal") {
      throw pptxSecurity(
        "External OPC relationships are forbidden",
        "external-relationship",
        relationshipsPart,
      );
    }
    if (/^(?:https?|ftp|file|data|javascript):/i.test(target)) {
      throw pptxSecurity(
        "External OPC relationship target is forbidden",
        "external-relationship",
        relationshipsPart,
      );
    }
    const partName = resolvePartTarget(sourcePart, target, relationshipsPart);
    const relationship = { id, type, target, sourcePart, partName };
    validateRelationshipKind(context, relationship, relationshipsPart);
    relationships.push(relationship);
  }
  context.relationships += relationships.length;
  if (context.relationships > context.limits.relationships) {
    throw pptxSecurity(
      "PPTX exceeds its total relationship limit",
      "limit-exceeded",
      relationshipsPart,
    );
  }
  context.relationshipsCache.set(relationshipsPart, relationships);
  return relationships;
}

function validateRelationshipKind(
  context: ImportContext,
  relationship: Relationship,
  relationshipsPart: string,
): void {
  const suffix = relationship.type.slice(relationship.type.lastIndexOf("/") + 1);
  const standardOfficeRelationship = relationship.type === `${OFFICE_RELATIONSHIP_BASE}${suffix}`;
  const standardPackageRelationship = relationship.type === `${PACKAGE_RELATIONSHIP_BASE}${suffix}`;
  if (
    !standardOfficeRelationship &&
    !standardPackageRelationship &&
    !ALLOWED_EXACT_RELATIONSHIPS.has(relationship.type)
  ) {
    throw pptxSecurity(
      `Unsupported or non-standard presentation relationship type: ${relationship.type}`,
      "invalid-package",
      relationshipsPart,
    );
  }
  if (ACTIVE_RELATIONSHIP_SUFFIX.test(suffix)) {
    throw pptxSecurity(
      "Active or remote presentation relationship is forbidden",
      "active-content",
      relationshipsPart,
    );
  }
  if (!KNOWN_RELATIONSHIP_SUFFIXES.has(suffix)) {
    markSourceOnly(context, [relationshipsPart, relationship.partName]);
  }
  if (suffix === "package") {
    const safeChartWorkbook =
      /^ppt\/charts\/chart\d+\.xml$/i.test(relationship.sourcePart) &&
      /^ppt\/embeddings\/[^/]+\.xlsx$/i.test(relationship.partName);
    if (!safeChartWorkbook) {
      throw pptxSecurity(
        "Embedded packages are forbidden outside chart data workbooks",
        "active-content",
        relationshipsPart,
      );
    }
  }
  if (suffix === "hyperlink") {
    context.unsupportedParts.add(relationshipsPart);
    context.issues.push(fidelityIssue("hyperlink", [relationshipsPart]));
  }
  if (SOURCE_ONLY_RELATIONSHIP_SUFFIXES.has(suffix)) {
    context.unsupportedParts.add(relationshipsPart);
    context.issues.push(fidelityIssue("theme", [relationshipsPart, relationship.partName]));
  }
}

function classifySourceOnlyParts(context: ImportContext): void {
  for (const entry of context.entries.values()) {
    if (!entry.directory && !isKnownPptxPart(entry.name)) {
      markSourceOnly(context, [entry.name, "[Content_Types].xml"]);
    }
  }
}

function markSourceOnly(context: ImportContext, parts: readonly string[]): void {
  for (const part of parts) context.unsupportedParts.add(part);
  context.issues.push(fidelityIssue("source-only", parts));
}

function isKnownPptxPart(name: string): boolean {
  return KNOWN_PPTX_PART_PATTERNS.some((pattern) => pattern.test(name));
}

function isActiveContentType(contentType: string): boolean {
  return /(?:macroEnabled|vbaProject|activeX|oleObject|javascript|ecmascript|x-msdownload|executable|powershell|shellscript|text\/html)/i.test(
    contentType,
  );
}

function validateRelationshipTargets(context: ImportContext): void {
  for (const relationships of context.relationshipsCache.values()) {
    for (const relationship of relationships) {
      const suffix = relationship.type.slice(relationship.type.lastIndexOf("/") + 1);
      if (suffix === "hyperlink") continue;
      if (!context.entries.has(relationship.partName)) {
        throw pptxSecurity(
          "OPC relationship targets a missing package part",
          "invalid-package",
          relationship.partName,
        );
      }
    }
  }
}

async function preflightEmbeddedXlsx(
  context: ImportContext,
  entry: BoundedZipEntry,
  bytes: Uint8Array,
): Promise<void> {
  if (entry.expandedSize > context.limits.nestedPackageBytes) {
    throw pptxSecurity(
      "Embedded chart workbook exceeds its byte limit",
      "limit-exceeded",
      entry.name,
    );
  }
  const nested = parseBoundedZip(
    bytes,
    {
      entries: Math.min(context.limits.entries, 10_000),
      compressedEntryBytes: context.limits.nestedPackageBytes,
      expandedEntryBytes: context.limits.nestedPackageBytes,
      expandedBytes: context.limits.nestedPackageBytes,
      compressionRatio: context.limits.compressionRatio,
      compressionRatioThreshold: 1_048_576,
    },
    pptxZipFailure,
  );
  context.nestedEntries += nested.length;
  context.nestedExpandedBytes += nested.reduce((sum, part) => sum + part.expandedSize, 0);
  if (
    context.nestedEntries > context.limits.nestedEntries ||
    context.nestedExpandedBytes > context.limits.nestedExpandedBytes
  ) {
    throw pptxSecurity(
      "Embedded chart workbooks exceed the global nested archive budget",
      "limit-exceeded",
      entry.name,
    );
  }
  for (const nestedEntry of nested) {
    rejectNestedWorkbookEntry(nestedEntry.name, entry.name);
    if (nestedEntry.directory) continue;
    if (isXmlPart(nestedEntry.name)) {
      const xmlBytes = await inflateBoundedZipEntry(
        bytes,
        nestedEntry,
        context.limits.nestedPackageBytes,
        pptxZipFailure,
      );
      const root = parsePptxXmlPart(
        xmlBytes,
        `${entry.name}!/${nestedEntry.name}`,
        context.xmlBudget,
      );
      if (nestedEntry.name.endsWith(".rels")) {
        for (const relationship of pptxXmlChildren(root)) {
          if (relationship.localName !== "Relationship") {
            throw pptxSecurity(
              "Embedded workbook relationship XML is invalid",
              "invalid-package",
              entry.name,
            );
          }
          const targetMode = pptxXmlAttribute(relationship, "TargetMode") ?? "Internal";
          const target = requiredAttribute(
            relationship,
            "Target",
            `${entry.name}!/${nestedEntry.name}`,
          );
          if (
            targetMode !== "Internal" ||
            /^(?:https?|ftp|file|data|javascript):/i.test(target) ||
            target.includes("\\") ||
            /%(?:2e|2f|5c)/i.test(target)
          ) {
            throw pptxSecurity(
              "Embedded chart workbook contains an external relationship",
              "external-relationship",
              entry.name,
            );
          }
        }
      }
      if (pptxXmlDescendants(root, "f").length > 0) {
        throw pptxSecurity(
          "Formula-bearing embedded chart workbooks are not retained",
          "active-content",
          entry.name,
        );
      }
    } else {
      await verifyBoundedZipEntry(
        bytes,
        nestedEntry,
        context.limits.nestedPackageBytes,
        pptxZipFailure,
      );
    }
  }
}

function rejectNestedWorkbookEntry(name: string, container: string): void {
  if (
    /(?:^|\/)(?:vbaProject|vbaData)\.bin$/i.test(name) ||
    /(?:^|\/)(?:activeX|embeddings|externalLinks|connections|queryTables|webextensions)(?:\/|$)/i.test(
      name,
    ) ||
    /\.(?:exe|dll|com|msi|js|vbs|bat|cmd|ps1|sh|scr|jar)$/i.test(name)
  ) {
    throw pptxSecurity(
      `Embedded chart workbook contains active content: ${name}`,
      "active-content",
      container,
    );
  }
}

function rejectActiveEntry(name: string, directory = false): void {
  const safeChartWorkbook = /^ppt\/embeddings\/[^/]+\.xlsx$/i.test(name);
  if (
    /(?:^|\/)(?:vbaProject|vbaData)\.bin$/i.test(name) ||
    /(?:^|\/)(?:activeX|oleObject|externalLinks|connections|webextensions)(?:\/|$)/i.test(name) ||
    /^ppt\/(?:audio|video)\//i.test(name) ||
    (/^ppt\/embeddings\//i.test(name) && !directory && !safeChartWorkbook) ||
    (!directory && /\.(?:zip|docx|dotx|xlsx|xltx|pptx|ppsx)$/i.test(name) && !safeChartWorkbook) ||
    /\.(?:exe|dll|com|msi|js|vbs|vbe|bat|cmd|ps1|sh|scr|jar|ppam|pptm|svg|svgz|html?|mhtml)$/i.test(
      name,
    )
  ) {
    throw pptxSecurity("Active presentation content is forbidden", "active-content", name);
  }
}

export function isRasterMediaPart(name: string): boolean {
  return /^ppt\/media\/[^/]+\.(?:png|jpe?g|gif|webp)$/i.test(name);
}

function reserveRetained(context: ImportContext, bytes: number, partName: string): void {
  context.retainedBytes += bytes;
  if (context.retainedBytes > context.limits.retainedBytes) {
    throw pptxSecurity("PPTX exceeds its retained-memory budget", "limit-exceeded", partName);
  }
}

function relationshipPartName(sourcePart: string): string {
  if (sourcePart === "") return "_rels/.rels";
  const slash = sourcePart.lastIndexOf("/");
  const directory = slash < 0 ? "" : sourcePart.slice(0, slash + 1);
  const file = slash < 0 ? sourcePart : sourcePart.slice(slash + 1);
  return `${directory}_rels/${file}.rels`;
}

function relationshipSourcePart(relationshipPart: string): string {
  if (relationshipPart === "_rels/.rels") return "";
  const match = /^(.*\/)?_rels\/([^/]+)\.rels$/.exec(relationshipPart);
  if (!match) {
    throw pptxSecurity("Invalid relationships part path", "invalid-package", relationshipPart);
  }
  return `${match[1] ?? ""}${match[2] ?? ""}`;
}

function resolvePartTarget(sourcePart: string, target: string, relationshipPart: string): string {
  if (
    /[\u0000-\u001f\u007f]/.test(target) ||
    target.includes("\\") ||
    target.startsWith("//") ||
    /%(?:2e|2f|5c)/i.test(target)
  ) {
    throw pptxSecurity("Unsafe OPC relationship target", "invalid-package", relationshipPart);
  }
  const packageAbsolute = target.startsWith("/");
  const relative = packageAbsolute ? target.slice(1) : target;
  const base =
    !packageAbsolute && sourcePart.includes("/")
      ? sourcePart.slice(0, sourcePart.lastIndexOf("/") + 1)
      : "";
  const combined = `${base}${relative}`;
  if (combined.length === 0 || combined.length > 4_096 || combined.includes("//")) {
    throw pptxSecurity("Invalid OPC relationship target", "invalid-package", relationshipPart);
  }
  const output: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (output.length === 0) {
        throw pptxSecurity(
          "OPC relationship escapes the package root",
          "invalid-package",
          relationshipPart,
        );
      }
      output.pop();
    } else output.push(segment);
    if (output.length > 256) {
      throw pptxSecurity("OPC relationship path is too deep", "limit-exceeded", relationshipPart);
    }
  }
  return output.join("/");
}

const KNOWN_RELATIONSHIP_SUFFIXES = new Set([
  "officeDocument",
  "core-properties",
  "extended-properties",
  "custom-properties",
  "slideMaster",
  "slideLayout",
  "slide",
  "notesMaster",
  "notesSlide",
  "theme",
  "presProps",
  "viewProps",
  "tableStyles",
  "chart",
  "image",
  "package",
  "hyperlink",
  "handoutMaster",
  "font",
  "tags",
  "customXml",
  "comments",
  "commentAuthors",
  "diagramData",
  "diagramLayout",
  "diagramColors",
  "diagramQuickStyle",
  "thumbnail",
]);

const ACTIVE_RELATIONSHIP_SUFFIX =
  /^(?:vbaProject|activeX|oleObject|audio|video|media|externalLink|attachedTemplate|control|webVideo|linkedData|externalData)$/i;

const SOURCE_ONLY_RELATIONSHIP_SUFFIXES = new Set([
  "handoutMaster",
  "font",
  "tags",
  "customXml",
  "comments",
  "commentAuthors",
  "diagramData",
  "diagramLayout",
  "diagramColors",
  "diagramQuickStyle",
]);

const ALLOWED_EXACT_RELATIONSHIPS = new Set([
  "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
  "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail",
  // Inert parts current PowerPoint adds outside the OOXML namespaces. They are kept as source-only.
  "http://schemas.microsoft.com/office/2011/relationships/chartStyle",
  "http://schemas.microsoft.com/office/2011/relationships/chartColorStyle",
  "http://schemas.microsoft.com/office/2015/10/relationships/revisionInfo",
  "http://schemas.microsoft.com/office/2016/11/relationships/changesInfo",
  "http://schemas.microsoft.com/office/2018/10/relationships/authors",
  "http://schemas.microsoft.com/office/2018/10/relationships/comments",
]);

const KNOWN_DEFAULT_CONTENT_TYPES = new Set([
  "rels\0application/vnd.openxmlformats-package.relationships+xml",
  "xml\0application/xml",
  "png\0image/png",
  "jpg\0image/jpeg",
  "jpeg\0image/jpeg",
  "jpg\0image/jpg",
  "gif\0image/gif",
  "webp\0image/webp",
  "svg\0image/svg+xml",
  "m4v\0video/mp4",
  "mp4\0video/mp4",
  "vml\0application/vnd.openxmlformats-officedocument.vmlDrawing",
  "xlsx\0application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const KNOWN_PPTX_PART_PATTERNS: readonly RegExp[] = [
  /^\[Content_Types\]\.xml$/,
  /^_rels\/\.rels$/,
  /^docProps\/(?:app|core|custom)\.xml$/,
  /^docProps\/thumbnail\.(?:jpe?g|png)$/i,
  /^ppt\/presentation\.xml$/,
  /^ppt\/(?:presProps|viewProps|tableStyles)\.xml$/,
  /^ppt\/(?:_rels\/presentation\.xml|slides\/_rels\/slide\d+\.xml|slideMasters\/_rels\/slideMaster\d+\.xml|slideLayouts\/_rels\/slideLayout\d+\.xml|notesSlides\/_rels\/notesSlide\d+\.xml|notesMasters\/_rels\/notesMaster\d+\.xml|charts\/_rels\/chart\d+\.xml)\.rels$/,
  /^ppt\/(?:slides\/slide\d+|slideMasters\/slideMaster\d+|slideLayouts\/slideLayout\d+|notesSlides\/notesSlide\d+|notesMasters\/notesMaster\d+|charts\/chart\d+|theme\/theme\d+)\.xml$/,
  /^ppt\/media\/[^/]+\.(?:png|jpe?g|gif|webp)$/i,
  /^ppt\/embeddings\/[^/]+\.xlsx$/i,
];
