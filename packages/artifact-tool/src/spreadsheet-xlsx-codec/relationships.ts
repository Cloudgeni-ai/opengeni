import { securityError } from "./package-parts";
import type { InspectedRelationship } from "./xml-inspection";

type RelationshipPolicy = {
  source: RegExp;
  kind: string;
  target: RegExp;
  opaque?: boolean;
};

const RELATIONSHIP_POLICIES: readonly RelationshipPolicy[] = [
  { source: /^$/, kind: "officeDocument", target: /^xl\/workbook\.xml$/i },
  { source: /^$/, kind: "core-properties", target: /^docProps\/core\.xml$/i },
  {
    source: /^$/,
    kind: "extended-properties",
    target: /^docProps\/app\.xml$/i,
  },
  {
    source: /^$/,
    kind: "custom-properties",
    target: /^docProps\/custom\.xml$/i,
    opaque: true,
  },
  {
    source: /^$/,
    kind: "thumbnail",
    target: /^docProps\/thumbnail\.(?:png|jpe?g)$/i,
    opaque: true,
  },
  {
    source: /^xl\/worksheets\/[^/]+\.xml$/i,
    kind: "printerSettings",
    target: /^xl\/printerSettings\/[^/]+\.bin$/i,
    opaque: true,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "styles",
    target: /^xl\/styles\.xml$/i,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "theme",
    target: /^xl\/theme\/[^/]+\.xml$/i,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "sharedStrings",
    target: /^xl\/sharedStrings\.xml$/i,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "worksheet",
    target: /^xl\/worksheets\/[^/]+\.xml$/i,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "calcChain",
    target: /^xl\/calcChain\.xml$/i,
  },
  {
    // Marks the cells of dynamic arrays; the values are in the sheets.
    source: /^xl\/workbook\.xml$/i,
    kind: "sheetMetadata",
    target: /^xl\/metadata\.xml$/i,
    opaque: true,
  },
  {
    source: /^xl\/worksheets\/[^/]+\.xml$/i,
    kind: "comments",
    target: /^xl\/comments(?:\/[^/]+|[^/]*)\.xml$/i,
    opaque: true,
  },
  {
    source: /^xl\/worksheets\/[^/]+\.xml$/i,
    kind: "vmlDrawing",
    target: /^xl\/drawings\/[^/]+\.vml$/i,
    opaque: true,
  },
  {
    source: /^xl\/worksheets\/[^/]+\.xml$/i,
    kind: "table",
    target: /^xl\/tables\/[^/]+\.xml$/i,
  },
  {
    source: /^xl\/worksheets\/[^/]+\.xml$/i,
    kind: "drawing",
    target: /^xl\/drawings\/[^/]+\.xml$/i,
  },
  {
    source: /^xl\/drawings\/[^/]+\.xml$/i,
    kind: "image",
    target: /^xl\/media\/[^/]+\.(?:png|jpe?g|gif)$/i,
  },
  {
    source: /^xl\/drawings\/[^/]+\.xml$/i,
    kind: "chart",
    target: /^xl\/charts\/[^/]+\.xml$/i,
    opaque: true,
  },
  {
    source: /^xl\/charts\/[^/]+\.xml$/i,
    kind: "image",
    target: /^xl\/media\/[^/]+\.(?:png|jpe?g|gif)$/i,
    opaque: true,
  },
  {
    source: /^xl\/charts\/[^/]+\.xml$/i,
    kind: "themeOverride",
    target: /^xl\/theme\/[^/]+\.xml$/i,
    opaque: true,
  },
  {
    source: /^xl\/workbook\.xml$/i,
    kind: "customXml",
    target: /^customXml\/item\d+\.xml$/i,
    opaque: true,
  },
  {
    source: /^customXml\/item\d+\.xml$/i,
    kind: "customXmlProps",
    target: /^customXml\/itemProps\d+\.xml$/i,
    opaque: true,
  },
];

const OFFICE_RELATIONSHIP_PREFIXES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/",
  "http://purl.oclc.org/ooxml/officeDocument/relationships/",
  "http://schemas.microsoft.com/office/2006/relationships/",
] as const;

export function inspectRelationshipTag(
  attributes: ReadonlyMap<string, string>,
  entryName: string,
  entryNames: ReadonlyMap<string, string>,
): InspectedRelationship {
  const source = relationshipSource(entryName);
  for (const name of attributes.keys()) {
    if (!["Id", "Type", "Target", "TargetMode"].includes(name)) {
      throw securityError("OOXML relationship attributes are unsupported", "unsafe-xml", entryName);
    }
  }
  const type = attributes.get("Type");
  const target = attributes.get("Target");
  const id = attributes.get("Id");
  if (!id || id.length > 512 || !type || type.length > 2_048 || !target || target.length > 4_096) {
    throw securityError(
      "OOXML relationship is missing or exceeds required attributes",
      "unsafe-xml",
      entryName,
    );
  }
  if ((attributes.get("TargetMode") ?? "Internal") !== "Internal") {
    throw securityError(
      "External OOXML relationships are forbidden",
      "external-relationship",
      entryName,
    );
  }
  const kind = relationshipKind(type);
  const resolvedTarget = resolveRelationshipTarget(source, target, entryName);
  if (source !== "" && !entryNames.has(source.toLowerCase())) {
    throw securityError("OOXML relationship source part is missing", "invalid-package", entryName);
  }
  const policy = RELATIONSHIP_POLICIES.find(
    (candidate) =>
      candidate.kind === kind &&
      candidate.source.test(source) &&
      candidate.target.test(resolvedTarget),
  );
  if (!policy) {
    throw securityError(
      "Unsupported OOXML relationship type or target",
      "active-content",
      entryName,
    );
  }
  if (!entryNames.has(resolvedTarget.toLowerCase())) {
    throw securityError(
      "OOXML relationship target is missing from the package",
      "invalid-package",
      entryName,
    );
  }
  return {
    id,
    kind: kind!,
    sourcePart: source,
    type,
    targetPart: entryNames.get(resolvedTarget.toLowerCase())!,
    opaque: policy.opaque === true,
  };
}

function relationshipKind(type: string): string | null {
  if (
    type === "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties"
  ) {
    return "core-properties";
  }
  if (type === "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail") {
    return "thumbnail";
  }
  for (const prefix of OFFICE_RELATIONSHIP_PREFIXES) {
    if (type.startsWith(prefix)) {
      const kind = type.slice(prefix.length);
      return /^[A-Za-z][A-Za-z0-9.-]*$/.test(kind) ? kind : null;
    }
  }
  return null;
}

function relationshipSource(entryName: string): string {
  if (entryName.toLowerCase() === "_rels/.rels") return "";
  const match = /^(.*\/)_rels\/([^/]+)\.rels$/i.exec(entryName);
  if (!match) {
    throw securityError(
      "OOXML relationship part has an invalid location",
      "invalid-package",
      entryName,
    );
  }
  return `${match[1]}${match[2]}`;
}

function resolveRelationshipTarget(source: string, target: string, entryName: string): string {
  if (
    target.length === 0 ||
    target.includes("\\") ||
    target.includes("%") ||
    target.includes("?") ||
    target.includes("#") ||
    target.startsWith("//") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) ||
    /[\u0000-\u001f\u007f]/.test(target)
  ) {
    throw securityError(
      "External or ambiguous OOXML relationship target",
      "external-relationship",
      entryName,
    );
  }
  // A leading slash starts at the package root, as openpyxl writes every target.
  const segments =
    source.includes("/") && !target.startsWith("/") ? source.split("/").slice(0, -1) : [];
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        throw securityError(
          "OOXML relationship escapes the package root",
          "external-relationship",
          entryName,
        );
      }
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (segments.length === 0) {
    throw securityError("OOXML relationship target is empty", "invalid-package", entryName);
  }
  return segments.join("/");
}
