import { type BoundedZipFailure, parseBoundedZip } from "../bounded-zip";
import type { DocumentOpaqueContentType, DocumentOpaqueRelationship } from "../document-docx-api";
import { booleanValue } from "./attribute-values";
import { type Relationship, type ZipEntry, limitError } from "./context";
import {
  DEFAULT_LIMITS,
  DocxImportError,
  type DocxImportErrorCode,
  type DocxImportLimits,
} from "./contract";
import { assertAllowedAttributes, assertAllowedContentChildren } from "./unsupported";
import {
  type XmlElement,
  assertExactAttributes,
  attribute,
  children,
  elementChildren,
  exactAttribute,
  firstChild,
  requireDefaultNamespaceTree,
  requireLeafElement,
  requireLocalName,
  requireWordNamespace,
  requiredAttribute,
  requiredExactAttribute,
  singletonChild,
} from "./xml";
import { compareCodeUnits } from "@opengeni/contracts/values";

export const WORD_RELATIONSHIP_BASE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";

const PACKAGE_RELATIONSHIP_BASE =
  "http://schemas.openxmlformats.org/package/2006/relationships/metadata/";

const CONTENT_TYPES_NAMESPACE = "http://schemas.openxmlformats.org/package/2006/content-types";

const RELATIONSHIPS_NAMESPACE = "http://schemas.openxmlformats.org/package/2006/relationships";

export function resolveLimits(options: Partial<DocxImportLimits>): DocxImportLimits {
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.getPrototypeOf(options) !== Object.prototype ||
    Object.getOwnPropertySymbols(options).length > 0
  )
    throw new DocxImportError("invalid_input", "DOCX import limits must be a plain data object");
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(options))) {
    if (!("value" in descriptor) || !descriptor.enumerable) {
      throw new DocxImportError(
        "invalid_input",
        "DOCX import limits must contain only enumerable data properties",
      );
    }
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_LIMITS, name)) {
      throw new DocxImportError("invalid_input", `Unknown DOCX import limit: ${name}`);
    }
  }
  const limits = { ...DEFAULT_LIMITS, ...options };
  for (const [name, value] of Object.entries(limits)) {
    if (
      !Number.isFinite(value) ||
      value <= 0 ||
      (name !== "maxCompressionRatio" && !Number.isInteger(value))
    ) {
      throw new DocxImportError("invalid_input", `Invalid DOCX import limit: ${name}`);
    }
  }
  // Limits are caller-tightenable, never caller-expandable. This keeps every
  // public invocation inside the browser-safe envelope audited here.
  for (const [name, cap] of Object.entries(DEFAULT_LIMITS) as Array<
    [keyof DocxImportLimits, number]
  >) {
    if (limits[name] > cap)
      throw new DocxImportError(
        "invalid_input",
        `${name} cannot exceed the hard safety cap of ${cap}`,
      );
  }
  return limits;
}

export async function readInput(input: Blob | ArrayBuffer, maxBytes: number): Promise<Uint8Array> {
  if (input instanceof ArrayBuffer) {
    if (input.byteLength > maxBytes) throw limitError("Compressed DOCX exceeds maxCompressedBytes");
    return new Uint8Array(input);
  }
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    if (input.size > maxBytes) throw limitError("Compressed DOCX exceeds maxCompressedBytes");
    return new Uint8Array(await input.arrayBuffer());
  }
  throw new DocxImportError("invalid_input", "DOCX input must be a Blob or ArrayBuffer");
}

export function parseZipDirectory(bytes: Uint8Array, limits: DocxImportLimits): ZipEntry[] {
  return parseBoundedZip(
    bytes,
    {
      entries: limits.maxEntries,
      compressedEntryBytes: limits.maxEntryCompressedBytes,
      expandedEntryBytes: limits.maxEntryUncompressedBytes,
      expandedBytes: limits.maxTotalUncompressedBytes,
      compressionRatio: limits.maxCompressionRatio,
    },
    docxZipFailure,
  );
}

export function docxZipFailure(
  kind: Parameters<BoundedZipFailure>[0],
  message: string,
  partName?: string,
): never {
  const code: DocxImportErrorCode =
    kind === "limit"
      ? "limit_exceeded"
      : kind === "invalid"
        ? "invalid_zip"
        : kind === "platform"
          ? "unsupported_platform"
          : "unsupported_feature";
  throw new DocxImportError(code, message, partName);
}

export function validatePartNames(parts: readonly ZipEntry[]): Set<string> {
  const opaqueParts = new Set<string>();
  for (const entry of parts) {
    if (entry.directory) continue;
    const name = entry.name;
    const supported =
      name === "[Content_Types].xml" ||
      name === "_rels/.rels" ||
      /^docProps\/(?:core|app|custom)\.xml$/.test(name) ||
      name === "word/document.xml" ||
      name === "word/styles.xml" ||
      name === "word/numbering.xml" ||
      name === "word/comments.xml" ||
      name === "word/commentsExtended.xml" ||
      name === "word/footnotes.xml" ||
      name === "word/endnotes.xml" ||
      name === "word/settings.xml" ||
      name === "word/webSettings.xml" ||
      name === "word/fontTable.xml" ||
      /^word\/theme\/theme\d+\.xml$/.test(name) ||
      /^word\/(?:header|footer)\d+\.xml$/.test(name) ||
      /^word\/_rels\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments|fontTable)\.xml\.rels$/.test(
        name,
      );
    if (supported) {
      if (isSyntaxOnlyXmlPart(name)) opaqueParts.add(name);
      continue;
    }
    if (isSafeOpaquePartName(name)) {
      opaqueParts.add(name);
      continue;
    }
    const active =
      /(?:^|\/)(?:vbaProject|macros?|activeX|embeddings|oleObject|customUI|webExtensions?|signatures?|drm|encryptedPackage)(?:\/|\.|$)/i.test(
        name,
      );
    const media = /(?:^|\/)media(?:\/|$)|\.(?:png|jpe?g|gif|webp|svg|emf|wmf|tiff?|bmp|bin)$/i.test(
      name,
    );
    throw new DocxImportError(
      "unsupported_feature",
      active
        ? "Active, executable, embedded, encrypted, or signed DOCX content is unsupported"
        : media
          ? "DOCX media is not represented by the editable document model"
          : "DOCX part is neither represented nor in the inert opaque-part allowlist",
      name,
    );
  }
  return opaqueParts;
}

function isSafeOpaquePartName(partName: string): boolean {
  return (
    /^customXml\/item\d+\.xml$/.test(partName) ||
    /^customXml\/itemProps\d+\.xml$/.test(partName) ||
    /^customXml\/_rels\/item\d+\.xml\.rels$/.test(partName) ||
    partName === "word/glossary/document.xml" ||
    partName === "word/glossary/_rels/document.xml.rels"
  );
}

export function validatePackageParts(parts: ReadonlySet<string>): void {
  for (const required of ["[Content_Types].xml", "_rels/.rels", "word/document.xml"]) {
    if (!parts.has(required))
      throw new DocxImportError("invalid_package", "Required DOCX part is missing", required);
  }
}

export function isSyntaxOnlyXmlPart(partName: string): boolean {
  return (
    /^docProps\/(?:core|app|custom)\.xml$/.test(partName) ||
    partName === "word/webSettings.xml" ||
    partName === "word/fontTable.xml" ||
    /^word\/theme\/theme\d+\.xml$/.test(partName)
  );
}

export function validateContentTypes(
  root: XmlElement,
  parts: ReadonlySet<string>,
): Map<string, string> {
  requireLocalName(root, "Types", "[Content_Types].xml");
  requireDefaultNamespaceTree(root, CONTENT_TYPES_NAMESPACE, "[Content_Types].xml");
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const entry of elementChildren(root)) {
    if ((entry.name !== "Default" && entry.name !== "Override") || entry.localName !== entry.name) {
      throw new DocxImportError(
        "invalid_package",
        "Unknown content-type declaration",
        "[Content_Types].xml",
      );
    }
    assertExactAttributes(
      entry,
      entry.name === "Default"
        ? new Set(["Extension", "ContentType"])
        : new Set(["PartName", "ContentType"]),
      "[Content_Types].xml",
    );
    requireLeafElement(entry, "[Content_Types].xml");
    const contentType = exactAttribute(entry, "ContentType") ?? "";
    if (contentType.length === 0)
      throw new DocxImportError(
        "invalid_package",
        "Content-type declaration lacks ContentType",
        "[Content_Types].xml",
      );
    // A Default image MIME declaration is emitted even by some generators
    // that contain no image part. Actual binary/media parts are rejected by
    // validatePartNames; declarations alone carry no discarded content.
    if (
      /(?:macroEnabled|vbaProject|activeX|oleObject|encryptedPackage|digital-signature|customUI|webExtension)/i.test(
        contentType,
      )
    ) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported DOCX content type: ${contentType}`,
        "[Content_Types].xml",
      );
    }
    if (entry.localName === "Default") {
      const extension = requiredExactAttribute(
        entry,
        "Extension",
        "[Content_Types].xml",
      ).toLowerCase();
      if (!/^[a-z0-9]+$/.test(extension) || defaults.has(extension)) {
        throw new DocxImportError(
          "invalid_package",
          "Invalid or duplicate default content type",
          "[Content_Types].xml",
        );
      }
      defaults.set(extension, contentType);
    } else {
      const declared = requiredExactAttribute(entry, "PartName", "[Content_Types].xml");
      if (declared.length > 1_025)
        throw limitError("Override PartName exceeds its safety cap", "[Content_Types].xml");
      if (!declared.startsWith("/") || declared.includes("\\") || /%(?:2e|2f|5c)/i.test(declared)) {
        throw new DocxImportError(
          "invalid_package",
          "Unsafe override PartName",
          "[Content_Types].xml",
        );
      }
      const partName = declared.slice(1);
      let segmentCount = 1;
      for (let index = 0; index < partName.length; index += 1) {
        if (partName.charCodeAt(index) === 47 && ++segmentCount > 256) {
          throw limitError(
            "Override PartName exceeds its path-segment safety cap",
            "[Content_Types].xml",
          );
        }
      }
      const segments = partName.split("/");
      if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
        throw new DocxImportError(
          "invalid_package",
          "Unsafe override PartName",
          "[Content_Types].xml",
        );
      }
      const key = partName.toLowerCase();
      if (overrides.has(key))
        throw new DocxImportError(
          "invalid_package",
          "Duplicate override content type",
          "[Content_Types].xml",
        );
      if (!parts.has(partName))
        throw new DocxImportError(
          "invalid_package",
          "Content-type override targets a missing part",
          partName,
        );
      overrides.set(key, contentType);
    }
  }
  const contentTypeByPart = new Map<string, string>();
  for (const partName of parts.keys()) {
    if (partName === "[Content_Types].xml") continue;
    const extensionIndex = partName.lastIndexOf(".");
    const extension = extensionIndex < 0 ? "" : partName.slice(extensionIndex + 1).toLowerCase();
    const contentType = overrides.get(partName.toLowerCase()) ?? defaults.get(extension);
    if (!contentType) {
      throw new DocxImportError(
        "invalid_package",
        "Package part has no declared content type",
        partName,
      );
    }
    contentTypeByPart.set(partName, contentType);
  }
  const documentType = overrides.get("word/document.xml");
  if (
    documentType !==
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
  ) {
    throw new DocxImportError(
      "invalid_package",
      "word/document.xml has the wrong content type",
      "[Content_Types].xml",
    );
  }
  return contentTypeByPart;
}

export function isSafeOpaqueContentType(partName: string, contentType: string): boolean {
  if (
    /(?:macroEnabled|vbaProject|activeX|oleObject|encryptedPackage|digital-signature|customUI|webExtension)/i.test(
      contentType,
    )
  ) {
    return false;
  }
  if (partName.endsWith(".rels")) {
    return contentType === "application/vnd.openxmlformats-package.relationships+xml";
  }
  return (
    /^(?:application|text)\/xml$/i.test(contentType) ||
    /^(?:application|text)\/[A-Za-z0-9!#$&^_.+-]+\+xml$/i.test(contentType)
  );
}

export function parseRelationships(
  root: XmlElement,
  relationshipsPart: string,
  maxRelationships: number,
): Relationship[] {
  requireLocalName(root, "Relationships", relationshipsPart);
  requireDefaultNamespaceTree(root, RELATIONSHIPS_NAMESPACE, relationshipsPart);
  const sourcePart = relationshipSourcePart(relationshipsPart);
  const relationships: Relationship[] = [];
  const ids = new Set<string>();
  for (const child of elementChildren(root)) {
    if (relationships.length >= maxRelationships)
      throw limitError("Relationships part exceeds maxRelationshipsPerPart", relationshipsPart);
    if (child.name !== "Relationship")
      throw new DocxImportError(
        "invalid_package",
        "Unknown relationship element",
        relationshipsPart,
      );
    requireLeafElement(child, relationshipsPart);
    assertExactAttributes(
      child,
      new Set(["Id", "Type", "Target", "TargetMode"]),
      relationshipsPart,
    );
    const id = requiredExactAttribute(child, "Id", relationshipsPart);
    const type = requiredExactAttribute(child, "Type", relationshipsPart);
    const target = requiredExactAttribute(child, "Target", relationshipsPart);
    if (id.length > 512 || type.length > 2_048 || target.length > 4_096) {
      throw limitError(
        "Relationship Id, Type, or Target exceeds its safety cap",
        relationshipsPart,
      );
    }
    if (ids.has(id))
      throw new DocxImportError("invalid_package", "Duplicate relationship id", relationshipsPart);
    ids.add(id);
    if ((exactAttribute(child, "TargetMode") ?? "Internal") !== "Internal") {
      throw new DocxImportError(
        "unsupported_feature",
        "External DOCX relationships are unsupported",
        relationshipsPart,
      );
    }
    relationships.push({
      id,
      type,
      target,
      sourcePart,
      partName: resolvePartTarget(sourcePart, target, relationshipsPart),
    });
  }
  return relationships;
}

export function validateRelationships(
  relationships: readonly Relationship[],
  opaqueParts: ReadonlySet<string>,
): Relationship[] {
  const allowed = new Set([
    `${WORD_RELATIONSHIP_BASE}officeDocument`,
    `${WORD_RELATIONSHIP_BASE}styles`,
    `${WORD_RELATIONSHIP_BASE}settings`,
    `${WORD_RELATIONSHIP_BASE}webSettings`,
    `${WORD_RELATIONSHIP_BASE}theme`,
    `${WORD_RELATIONSHIP_BASE}fontTable`,
    `${WORD_RELATIONSHIP_BASE}numbering`,
    `${WORD_RELATIONSHIP_BASE}header`,
    `${WORD_RELATIONSHIP_BASE}footer`,
    `${WORD_RELATIONSHIP_BASE}comments`,
    "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
    `${WORD_RELATIONSHIP_BASE}footnotes`,
    `${WORD_RELATIONSHIP_BASE}endnotes`,
    `${PACKAGE_RELATIONSHIP_BASE}core-properties`,
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
  ]);
  const opaqueRelationships: Relationship[] = [];
  for (const relationship of relationships) {
    if (allowed.has(relationship.type)) {
      validateRelationshipRoute(relationship);
      if (opaqueParts.has(relationship.partName)) opaqueRelationships.push(relationship);
      continue;
    }
    if (!isSafeOpaqueRelationship(relationship) || !opaqueParts.has(relationship.partName)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported DOCX relationship: ${relationship.type}`,
        relationship.partName,
      );
    }
    opaqueRelationships.push(relationship);
  }
  const singletonTypes = new Set(
    [
      "styles",
      "settings",
      "webSettings",
      "theme",
      "fontTable",
      "numbering",
      "comments",
      "footnotes",
      "endnotes",
    ]
      .map((suffix) => `${WORD_RELATIONSHIP_BASE}${suffix}`)
      .concat(["http://schemas.microsoft.com/office/2011/relationships/commentsExtended"]),
  );
  const seenSingletons = new Set<string>();
  for (const relationship of relationships) {
    if (relationship.sourcePart !== "word/document.xml" || !singletonTypes.has(relationship.type))
      continue;
    if (seenSingletons.has(relationship.type)) {
      throw new DocxImportError(
        "invalid_package",
        "Document contains duplicate singleton relationships",
        relationship.partName,
      );
    }
    seenSingletons.add(relationship.type);
  }
  return opaqueRelationships;
}

function isSafeOpaqueRelationship(relationship: Relationship): boolean {
  const { sourcePart, type, partName } = relationship;
  if (type === `${WORD_RELATIONSHIP_BASE}customXml`) {
    return sourcePart === "word/document.xml" && /^customXml\/item\d+\.xml$/.test(partName);
  }
  if (type === `${WORD_RELATIONSHIP_BASE}customXmlProps`) {
    return (
      /^customXml\/item\d+\.xml$/.test(sourcePart) &&
      /^customXml\/itemProps\d+\.xml$/.test(partName)
    );
  }
  if (type === `${WORD_RELATIONSHIP_BASE}glossaryDocument`) {
    return sourcePart === "word/document.xml" && partName === "word/glossary/document.xml";
  }
  return false;
}

function validateRelationshipRoute(relationship: Relationship): void {
  const { sourcePart, type, partName } = relationship;
  if (sourcePart === "") {
    const expected = new Map<string, string>([
      [`${WORD_RELATIONSHIP_BASE}officeDocument`, "word/document.xml"],
      [`${PACKAGE_RELATIONSHIP_BASE}core-properties`, "docProps/core.xml"],
      [
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties",
        "docProps/app.xml",
      ],
      [
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
        "docProps/custom.xml",
      ],
    ]).get(type);
    if (!expected || partName !== expected) {
      throw new DocxImportError(
        "invalid_package",
        "Package-root relationship has an invalid type or target",
        partName,
      );
    }
    return;
  }
  if (sourcePart !== "word/document.xml") {
    // For the currently supported fidelity subset, generator-created story,
    // comment, note, and font relationship parts are empty. Any auxiliary
    // relationship necessarily points at content the DTO cannot represent.
    throw new DocxImportError(
      "unsupported_feature",
      "Relationships from auxiliary Word parts are not yet supported",
      sourcePart,
    );
  }
  const fixedTargets = new Map<string, string>([
    [`${WORD_RELATIONSHIP_BASE}styles`, "word/styles.xml"],
    [`${WORD_RELATIONSHIP_BASE}settings`, "word/settings.xml"],
    [`${WORD_RELATIONSHIP_BASE}webSettings`, "word/webSettings.xml"],
    [`${WORD_RELATIONSHIP_BASE}fontTable`, "word/fontTable.xml"],
    [`${WORD_RELATIONSHIP_BASE}numbering`, "word/numbering.xml"],
    [`${WORD_RELATIONSHIP_BASE}comments`, "word/comments.xml"],
    [`${WORD_RELATIONSHIP_BASE}footnotes`, "word/footnotes.xml"],
    [`${WORD_RELATIONSHIP_BASE}endnotes`, "word/endnotes.xml"],
    [
      "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
      "word/commentsExtended.xml",
    ],
  ]);
  const fixed = fixedTargets.get(type);
  const valid =
    fixed !== undefined
      ? partName === fixed
      : type === `${WORD_RELATIONSHIP_BASE}theme`
        ? /^word\/theme\/theme\d+\.xml$/.test(partName)
        : type === `${WORD_RELATIONSHIP_BASE}header`
          ? /^word\/header\d+\.xml$/.test(partName)
          : type === `${WORD_RELATIONSHIP_BASE}footer` && /^word\/footer\d+\.xml$/.test(partName);
  if (!valid)
    throw new DocxImportError(
      "invalid_package",
      "Document relationship has an invalid type or target",
      partName,
    );
}

export function validateRelationshipCoverage(
  parts: ReadonlySet<string>,
  relationships: readonly Relationship[],
): void {
  const targets = new Set(relationships.map((relationship) => relationship.partName));
  for (const partName of parts.keys()) {
    if (partName === "[Content_Types].xml" || partName.endsWith(".rels")) continue;
    if (!targets.has(partName))
      throw new DocxImportError(
        "invalid_package",
        "Package contains an orphaned content part",
        partName,
      );
  }
  for (const partName of parts.keys()) {
    if (!partName.endsWith(".rels") || partName === "_rels/.rels") continue;
    const sourcePart = relationshipSourcePart(partName);
    if (!parts.has(sourcePart))
      throw new DocxImportError(
        "invalid_package",
        "Relationships part has no source part",
        partName,
      );
  }
}

export function validateEmptyNotePart(
  root: XmlElement,
  itemName: "footnote" | "endnote",
  partName: string,
): void {
  requireLocalName(root, `${itemName}s`, partName);
  requireWordNamespace(root, partName);
  for (const item of elementChildren(root)) {
    if (item.localName !== itemName)
      throw new DocxImportError("invalid_package", `Unknown ${itemName} element`, partName);
    const id = Number(requiredAttribute(item, "id", partName));
    const type = attribute(item, "type");
    // Word generators commonly include separator and continuation-separator
    // records (the latter is often id 0). Their explicit type makes them
    // pagination metadata; any ordinary note must not be silently dropped.
    if (!Number.isInteger(id) || (type !== "separator" && type !== "continuationSeparator")) {
      throw new DocxImportError(
        "unsupported_feature",
        `DOCX ${itemName}s are not yet supported`,
        partName,
      );
    }
  }
}

export function validateSettings(root: XmlElement): {
  evenAndOddHeaders: boolean;
  trackRevisions: boolean;
} {
  requireLocalName(root, "settings", "word/settings.xml");
  requireWordNamespace(root, "word/settings.xml");
  assertAllowedContentChildren(
    root,
    new Set([
      "displayBackgroundShape",
      "evenAndOddHeaders",
      "trackRevisions",
      "compat",
      "documentProtection",
      "writeProtection",
    ]),
    "document settings",
  );
  for (const protectedFeature of ["documentProtection", "writeProtection"] as const) {
    if (firstChild(root, protectedFeature)) {
      throw new DocxImportError(
        "unsupported_feature",
        `DOCX ${protectedFeature} is not preserved by import`,
        "word/settings.xml",
      );
    }
  }
  const background = singletonChild(root, "displayBackgroundShape", "document settings");
  const evenAndOdd = singletonChild(root, "evenAndOddHeaders", "document settings");
  const trackRevisions = singletonChild(root, "trackRevisions", "document settings");
  const compat = singletonChild(root, "compat", "document settings");
  assertAllowedAttributes(background, new Set(["val"]), "display-background-shape setting");
  assertAllowedAttributes(evenAndOdd, new Set(["val"]), "even-and-odd-headers setting");
  assertAllowedAttributes(trackRevisions, new Set(["val"]), "track-revisions setting");
  assertAllowedAttributes(compat, new Set(), "compatibility settings");
  assertAllowedContentChildren(background, new Set(), "display-background-shape setting");
  assertAllowedContentChildren(evenAndOdd, new Set(), "even-and-odd-headers setting");
  assertAllowedContentChildren(trackRevisions, new Set(), "track-revisions setting");
  const tracksRevisions = booleanValue(trackRevisions, false);
  assertAllowedContentChildren(compat, new Set(["compatSetting"]), "compatibility settings");
  const seenCompat = new Set<string>();
  for (const setting of children(compat, "compatSetting")) {
    assertAllowedAttributes(setting, new Set(["name", "uri", "val"]), "compatibility setting");
    assertAllowedContentChildren(setting, new Set(), "compatibility setting");
    const name = attribute(setting, "name");
    const uri = attribute(setting, "uri");
    const value = attribute(setting, "val");
    const key = `${uri ?? ""}\u0000${name ?? ""}`;
    if (seenCompat.has(key))
      throw new DocxImportError(
        "invalid_package",
        "Duplicate compatibility setting",
        "word/settings.xml",
      );
    seenCompat.add(key);
    if (
      name !== "compatibilityMode" ||
      uri !== "http://schemas.microsoft.com/office/word" ||
      value !== "15"
    ) {
      throw new DocxImportError(
        "unsupported_feature",
        "Document compatibility setting is not represented",
        "word/settings.xml",
      );
    }
  }
  return { evenAndOddHeaders: booleanValue(evenAndOdd, false), trackRevisions: tracksRevisions };
}

function relationshipSourcePart(relationshipPart: string): string {
  if (relationshipPart === "_rels/.rels") return "";
  const match = /^(.*\/)?_rels\/([^/]+)\.rels$/.exec(relationshipPart);
  if (!match)
    throw new DocxImportError(
      "invalid_package",
      "Invalid relationships part name",
      relationshipPart,
    );
  return `${match[1] ?? ""}${match[2] ?? ""}`;
}

function resolvePartTarget(sourcePart: string, target: string, relationshipsPart: string): string {
  if (
    /[\u0000-\u001f\u007f]/.test(target) ||
    target.includes("\\") ||
    target.startsWith("//") ||
    /%(?:2e|2f|5c)/i.test(target)
  ) {
    throw new DocxImportError("invalid_package", "Unsafe relationship target", relationshipsPart);
  }
  const packageAbsolute = target.startsWith("/");
  const relativeTarget = packageAbsolute ? target.slice(1) : target;
  const base =
    !packageAbsolute && sourcePart.includes("/")
      ? sourcePart.slice(0, sourcePart.lastIndexOf("/") + 1)
      : "";
  const combined = `${base}${relativeTarget}`;
  if (combined.includes("//"))
    throw new DocxImportError(
      "invalid_package",
      "Relationship target contains an empty path segment",
      relationshipsPart,
    );
  let segmentCount = 1;
  for (let index = 0; index < combined.length; index += 1) {
    if (combined.charCodeAt(index) === 47) {
      segmentCount += 1;
      if (segmentCount > 256)
        throw limitError(
          "Relationship target exceeds its path-segment safety cap",
          relationshipsPart,
        );
    }
  }
  const output: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "")
      throw new DocxImportError(
        "invalid_package",
        "Relationship target contains an empty path segment",
        relationshipsPart,
      );
    if (segment === ".") continue;
    if (segment === "..") {
      if (output.length === 0)
        throw new DocxImportError(
          "invalid_package",
          "Relationship target escapes the package root",
          relationshipsPart,
        );
      output.pop();
    } else output.push(segment);
  }
  return output.join("/");
}

export function compareOpaqueRelationships(
  left: DocumentOpaqueRelationship,
  right: DocumentOpaqueRelationship,
): number {
  return (
    compareCodeUnits(left.sourcePart, right.sourcePart) ||
    compareCodeUnits(left.type, right.type) ||
    compareCodeUnits(left.targetPart, right.targetPart)
  );
}

export function compareOpaqueContentTypes(
  left: DocumentOpaqueContentType,
  right: DocumentOpaqueContentType,
): number {
  return (
    compareCodeUnits(left.partName, right.partName) ||
    compareCodeUnits(left.contentType, right.contentType)
  );
}
