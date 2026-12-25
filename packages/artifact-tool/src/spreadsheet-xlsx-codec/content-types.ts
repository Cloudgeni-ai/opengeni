import type { SpreadsheetOpaqueContentType } from "../spreadsheet-xlsx-api";
import {
  type ZipEntry,
  inertBinaryContentType,
  isCanonicalPartName,
  isInspectableXml,
  isMediaPart,
  securityError,
} from "./package-parts";
import type { ContentTypeDeclaration } from "./xml-inspection";

export function mediaTypeForExtension(name: string): "image/png" | "image/jpeg" | "image/gif" {
  if (/\.png$/i.test(name)) return "image/png";
  if (/\.jpe?g$/i.test(name)) return "image/jpeg";
  if (/\.gif$/i.test(name)) return "image/gif";
  throw securityError("Spreadsheet media extension is unsupported", "active-content", name);
}

export function resolveContentTypes(
  entries: readonly ZipEntry[],
  declarations: readonly ContentTypeDeclaration[],
  mediaTypes: ReadonlyMap<string, string>,
  opaqueParts: Set<string>,
): SpreadsheetOpaqueContentType[] {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const existing = new Set(
    entries.filter((entry) => !entry.directory).map((entry) => entry.name.toLowerCase()),
  );
  for (const declaration of declarations) {
    if (declaration.kind === "default") {
      if (defaults.has(declaration.extension)) {
        throw securityError(
          "XLSX has duplicate default content types",
          "invalid-package",
          "[Content_Types].xml",
        );
      }
      defaults.set(declaration.extension, declaration.contentType);
    } else {
      const key = declaration.partName.toLowerCase();
      if (overrides.has(key) || !existing.has(key)) {
        throw securityError(
          "XLSX has duplicate or dangling content type overrides",
          "invalid-package",
          declaration.partName,
        );
      }
      overrides.set(key, declaration.contentType);
    }
  }
  const output: SpreadsheetOpaqueContentType[] = [];
  for (const entry of entries) {
    if (entry.directory || entry.name === "[Content_Types].xml") continue;
    const extension = entry.name.includes(".")
      ? entry.name.slice(entry.name.lastIndexOf(".") + 1).toLowerCase()
      : "";
    const contentType = overrides.get(entry.name.toLowerCase()) ?? defaults.get(extension);
    if (!contentType) {
      throw securityError("XLSX part has no declared content type", "invalid-package", entry.name);
    }
    rejectActiveContentType(contentType, entry.name);
    if (/\.rels$/i.test(entry.name)) {
      if (contentType !== "application/vnd.openxmlformats-package.relationships+xml") {
        throw securityError("Relationship part MIME is inconsistent", "active-content", entry.name);
      }
    } else if (isMediaPart(entry.name)) {
      if (contentType !== mediaTypes.get(entry.name.toLowerCase())) {
        throw securityError(
          "Spreadsheet media content type is MIME-confused",
          "active-content",
          entry.name,
        );
      }
    } else if (inertBinaryContentType(entry.name)) {
      if (contentType !== inertBinaryContentType(entry.name)) {
        throw securityError(
          "Inert part content type is inconsistent",
          "active-content",
          entry.name,
        );
      }
    } else if (/\.vml$/i.test(entry.name)) {
      if (contentType !== "application/vnd.openxmlformats-officedocument.vmlDrawing") {
        throw securityError("VML content type is inconsistent", "active-content", entry.name);
      }
    } else if (isInspectableXml(entry.name) && !isXmlContentType(contentType)) {
      throw securityError("XML part has a non-XML content type", "active-content", entry.name);
    }
    if (opaqueParts.has(entry.name)) output.push({ partName: entry.name, contentType });
  }
  return output;
}

function isXmlContentType(contentType: string): boolean {
  return (
    contentType === "application/xml" ||
    contentType === "text/xml" ||
    /\+xml(?:;|$)/i.test(contentType)
  );
}

export function inspectContentTypeTag(
  localName: "Default" | "Override",
  attributes: ReadonlyMap<string, string>,
  entryName: string,
): ContentTypeDeclaration {
  const expected =
    localName === "Default"
      ? new Set(["Extension", "ContentType"])
      : new Set(["PartName", "ContentType"]);
  if ([...attributes.keys()].some((name) => !expected.has(name))) {
    throw securityError("OOXML content type has unsupported attributes", "unsafe-xml", entryName);
  }
  const contentType = attributes.get("ContentType");
  if (!contentType || contentType.length > 2_048 || !/^[\x21-\x7e]+$/.test(contentType)) {
    throw securityError("OOXML content type is missing or invalid", "unsafe-xml", entryName);
  }
  if (localName === "Default") {
    // Some writers declare types for parts they do not write. Only the type of a part that is
    // there matters, and `resolveContentTypes` checks each of those.
    const extension = attributes.get("Extension");
    if (!extension || extension.length > 32 || !/^[A-Za-z0-9]+$/.test(extension)) {
      throw securityError("OOXML default extension is invalid", "unsafe-xml", entryName);
    }
    return { kind: "default", extension: extension.toLowerCase(), contentType };
  }
  rejectActiveContentType(contentType, entryName);
  const rawPartName = attributes.get("PartName");
  if (!rawPartName || !rawPartName.startsWith("/") || rawPartName.length > 2_049) {
    throw securityError("OOXML override part name is invalid", "unsafe-xml", entryName);
  }
  const partName = rawPartName.slice(1);
  if (!isCanonicalPartName(partName)) {
    throw securityError("OOXML override part name is non-canonical", "invalid-package", entryName);
  }
  return { kind: "override", partName, contentType };
}

function rejectActiveContentType(contentType: string, entryName: string): void {
  if (
    /(?:macroenabled|vba|ole|activex|external(?:link|data)|connections?|querytable|webextension|html|javascript|svg|executable|encrypted|signature)/i.test(
      contentType,
    )
  ) {
    throw securityError("Active OOXML content types are unsupported", "active-content", entryName);
  }
}
