import { type ImportBudget, limitError } from "./context";
import { DocxImportError } from "./contract";
import { COMMENTS_EXTENDED_NAMESPACE, decodeUtf8, stripUndefined } from "./values";

const WORDPROCESSINGML_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

type XmlNode = XmlElement | XmlText;

export type XmlElement = {
  type: "element";
  name: string;
  localName: string;
  attributes: ReadonlyMap<string, string>;
  children: XmlNode[];
};

type XmlText = { type: "text"; value: string };

export function parseXmlPart(
  bytes: Uint8Array,
  partName: string,
  budget: ImportBudget,
): XmlElement {
  if (bytes.byteLength > budget.limits.maxXmlBytes)
    throw limitError("XML part exceeds maxXmlBytes", partName);
  budget.xmlBytes += bytes.byteLength;
  if (budget.xmlBytes > budget.limits.maxTotalXmlBytes)
    throw limitError("DOCX exceeds maxTotalXmlBytes", partName);
  const xml = decodeUtf8(bytes, "XML", partName);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new DocxImportError(
      "invalid_xml",
      "DOCTYPE and entity declarations are forbidden",
      partName,
    );
  }
  const parsed = parseXml(
    xml,
    partName,
    budget.limits.maxXmlDepth,
    budget.limits.maxXmlNodes - budget.xmlNodes,
    budget.limits.maxRetainedXmlCharacters - budget.xmlRetainedCharacters,
    budget.limits.maxXmlAttributesPerElement,
    partName.endsWith(".rels") ? budget.limits.maxRelationshipsPerPart : undefined,
  );
  validateNamespaceWellFormedness(parsed.root, partName);
  budget.xmlNodes += parsed.nodeCount;
  if (budget.xmlNodes > budget.limits.maxXmlNodes)
    throw limitError("DOCX exceeds maxXmlNodes", partName);
  budget.xmlRetainedCharacters += parsed.retainedCharacters;
  if (budget.xmlRetainedCharacters > budget.limits.maxRetainedXmlCharacters) {
    throw limitError("DOCX exceeds maxRetainedXmlCharacters", partName);
  }
  return parsed.root;
}

function parseXml(
  xml: string,
  partName: string,
  maxDepth: number,
  remainingNodes: number,
  remainingRetainedCharacters: number,
  maxAttributesPerElement: number,
  maxRootElementChildren: number | undefined,
): { root: XmlElement; nodeCount: number; retainedCharacters: number } {
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let cursor = 0;
  let nodeCount = 0;
  let retainedCharacters = 0;
  let sawXmlDeclaration = false;
  let rootElementChildren = 0;
  const addNode = (node: XmlNode): void => {
    nodeCount += 1;
    if (nodeCount > remainingNodes) throw limitError("DOCX exceeds maxXmlNodes", partName);
    retainedCharacters += retainedXmlCharacters(node);
    if (retainedCharacters > remainingRetainedCharacters) {
      throw limitError("DOCX exceeds maxRetainedXmlCharacters", partName);
    }
    const parent = stack.at(-1);
    if (parent) {
      if (parent === root && node.type === "element" && maxRootElementChildren !== undefined) {
        if (rootElementChildren >= maxRootElementChildren) {
          throw limitError("Relationships part exceeds maxRelationshipsPerPart", partName);
        }
        rootElementChildren += 1;
      }
      parent.children.push(node);
    } else if (node.type === "text" && isXmlWhitespace(node.value)) return;
    else if (node.type === "element" && !root) root = node;
    else
      throw new DocxImportError(
        "invalid_xml",
        "XML has multiple roots or text outside the root",
        partName,
      );
  };
  while (cursor < xml.length) {
    const opening = xml.indexOf("<", cursor);
    if (opening < 0) {
      const tail = xml.slice(cursor);
      if (tail.length > 0) addNode({ type: "text", value: decodeXmlEntities(tail, partName) });
      cursor = xml.length;
      break;
    }
    if (opening > cursor)
      addNode({ type: "text", value: decodeXmlEntities(xml.slice(cursor, opening), partName) });
    if (xml.startsWith("<!--", opening)) {
      const end = xml.indexOf("-->", opening + 4);
      const content = end < 0 ? "" : xml.slice(opening + 4, end);
      if (end < 0 || content.includes("--") || content.endsWith("-"))
        throw new DocxImportError("invalid_xml", "Malformed XML comment", partName);
      validateXmlCharacters(content, partName);
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith("<?", opening)) {
      const end = xml.indexOf("?>", opening + 2);
      if (end < 0)
        throw new DocxImportError("invalid_xml", "Malformed XML processing instruction", partName);
      const instruction = xml.slice(opening + 2, end);
      const validDeclaration =
        /^xml[\x20\t\r\n]+version=(?:"1\.[01]"|'1\.[01]')(?:[\x20\t\r\n]+encoding=(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[\x20\t\r\n]+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?[\x20\t\r\n]*$/.test(
          instruction,
        );
      if (!validDeclaration || opening !== 0 || root || stack.length > 0 || sawXmlDeclaration) {
        throw new DocxImportError(
          "invalid_xml",
          "XML processing instructions are unsupported",
          partName,
        );
      }
      sawXmlDeclaration = true;
      cursor = end + 2;
      continue;
    }
    if (xml.startsWith("<!", opening))
      throw new DocxImportError(
        "invalid_xml",
        "XML declarations and CDATA are unsupported",
        partName,
      );
    const end = findXmlTagEnd(xml, opening + 1, partName);
    const source = xml.slice(opening + 1, end);
    if (source.startsWith("/")) {
      const closing = /^\/([^\x20\t\r\n]+)[\x20\t\r\n]*$/.exec(source);
      const name = closing?.[1];
      if (!name || !XML_QNAME.test(name))
        throw new DocxImportError("invalid_xml", "Malformed XML closing tag", partName);
      const current = stack.pop();
      if (!current || current.name !== name)
        throw new DocxImportError("invalid_xml", "Mismatched XML closing tag", partName);
    } else {
      if (isXmlSpace(source[0]))
        throw new DocxImportError("invalid_xml", "XML start tag has leading whitespace", partName);
      const selfClosing = /\/[\x20\t\r\n]*$/.test(source);
      const element = parseXmlStartTag(
        selfClosing ? source.replace(/\/[\x20\t\r\n]*$/, "") : source,
        partName,
        maxAttributesPerElement,
      );
      addNode(element);
      if (!selfClosing) {
        stack.push(element);
        if (stack.length > maxDepth) throw limitError("XML exceeds maxXmlDepth", partName);
      }
    }
    cursor = end + 1;
  }
  if (stack.length > 0)
    throw new DocxImportError("invalid_xml", "XML document ended with unclosed elements", partName);
  if (!root) throw new DocxImportError("invalid_xml", "XML root element is missing", partName);
  return { root, nodeCount, retainedCharacters };
}

function retainedXmlCharacters(node: XmlNode): number {
  if (node.type === "text") return node.value.length;
  let characters = node.name.length + node.localName.length;
  for (const [name, value] of node.attributes) characters += name.length + value.length;
  return characters;
}

function findXmlTagEnd(xml: string, start: number, partName: string): number {
  let quote: string | undefined;
  for (let index = start; index < xml.length; index += 1) {
    const character = xml[index];
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === ">") return index;
  }
  throw new DocxImportError("invalid_xml", "Unterminated XML tag", partName);
}

function parseXmlStartTag(source: string, partName: string, maxAttributes: number): XmlElement {
  let cursor = 0;
  const skipSpace = (): void => {
    while (cursor < source.length && isXmlSpace(source[cursor])) cursor += 1;
  };
  skipSpace();
  const nameStart = cursor;
  while (cursor < source.length && !isXmlSpace(source[cursor])) cursor += 1;
  const name = source.slice(nameStart, cursor);
  if (!XML_QNAME.test(name))
    throw new DocxImportError("invalid_xml", "Invalid XML element name", partName);
  const attributes = new Map<string, string>();
  const localAttributeNames = new Set<string>();
  while (cursor < source.length) {
    if (!isXmlSpace(source[cursor]))
      throw new DocxImportError(
        "invalid_xml",
        "XML attributes must be separated by whitespace",
        partName,
      );
    skipSpace();
    if (cursor >= source.length) break;
    const attributeStart = cursor;
    while (cursor < source.length && !isXmlSpace(source[cursor]) && source[cursor] !== "=")
      cursor += 1;
    const attributeName = source.slice(attributeStart, cursor);
    if (!XML_QNAME.test(attributeName))
      throw new DocxImportError("invalid_xml", "Invalid XML attribute name", partName);
    skipSpace();
    if (source[cursor] !== "=")
      throw new DocxImportError("invalid_xml", "XML attribute lacks a value", partName);
    cursor += 1;
    skipSpace();
    const quote = source[cursor];
    if (quote !== '"' && quote !== "'")
      throw new DocxImportError("invalid_xml", "XML attribute value must be quoted", partName);
    cursor += 1;
    const valueStart = cursor;
    const valueEnd = source.indexOf(quote, valueStart);
    if (valueEnd < 0)
      throw new DocxImportError("invalid_xml", "Unterminated XML attribute value", partName);
    if (attributes.has(attributeName))
      throw new DocxImportError("invalid_xml", "Duplicate XML attribute", partName);
    if (attributes.size >= maxAttributes)
      throw limitError("XML element exceeds maxXmlAttributesPerElement", partName);
    const attributeLocalName = localName(attributeName);
    const namespaceDeclaration = attributeName === "xmlns" || attributeName.startsWith("xmlns:");
    if (!namespaceDeclaration && localAttributeNames.has(attributeLocalName)) {
      throw new DocxImportError(
        "invalid_xml",
        "Ambiguous namespace-local XML attributes",
        partName,
      );
    }
    localAttributeNames.add(attributeLocalName);
    const rawValue = source.slice(valueStart, valueEnd);
    if (rawValue.includes("<"))
      throw new DocxImportError(
        "invalid_xml",
        "XML attribute contains an unescaped less-than sign",
        partName,
      );
    attributes.set(attributeName, decodeXmlEntities(rawValue, partName));
    cursor = valueEnd + 1;
  }
  return { type: "element", name, localName: localName(name), attributes, children: [] };
}

// Deliberately ASCII: OOXML uses ASCII QNames, and accepting the full XML
// Unicode Name production would add a large parser surface for no fidelity.
// A QName has at most one colon and non-empty NCName components.
const XML_QNAME = /^(?:[A-Za-z_][A-Za-z0-9_.-]*:)?[A-Za-z_][A-Za-z0-9_.-]*$/;

function isXmlSpace(value: string | undefined): boolean {
  return value === " " || value === "\t" || value === "\r" || value === "\n";
}

export function isXmlWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) if (!isXmlSpace(value[index])) return false;
  return true;
}

function decodeXmlEntities(value: string, partName: string): string {
  validateXmlCharacters(value, partName);
  if (value.includes("]]>"))
    throw new DocxImportError("invalid_xml", "XML contains malformed character data", partName);
  let ampersand = value.indexOf("&");
  if (ampersand < 0) return value;
  const output: string[] = [];
  let cursor = 0;
  let referenceCount = 0;
  while (ampersand >= 0) {
    referenceCount += 1;
    if (referenceCount > 65_536)
      throw limitError("XML text node exceeds the entity-reference safety cap", partName);
    output.push(value.slice(cursor, ampersand));
    const semicolon = value.indexOf(";", ampersand + 1);
    const nestedAmpersand = value.indexOf("&", ampersand + 1);
    if (semicolon < 0 || (nestedAmpersand >= 0 && nestedAmpersand < semicolon)) {
      throw new DocxImportError(
        "invalid_xml",
        "XML contains an unterminated entity reference",
        partName,
      );
    }
    const entity = value.slice(ampersand + 1, semicolon);
    if (entity.length === 0 || entity.length > 16) {
      throw new DocxImportError(
        "invalid_xml",
        "XML contains a malformed entity reference",
        partName,
      );
    }
    output.push(decodeXmlEntity(entity, partName));
    cursor = semicolon + 1;
    ampersand = value.indexOf("&", cursor);
  }
  output.push(value.slice(cursor));
  return output.join("");
}

function decodeXmlEntity(entity: string, partName: string): string {
  if (entity === "amp") return "&";
  if (entity === "lt") return "<";
  if (entity === "gt") return ">";
  if (entity === "quot") return '"';
  if (entity === "apos") return "'";
  const decimal = /^#([0-9]+)$/.exec(entity);
  const hex = /^#x([0-9a-f]+)$/i.exec(entity);
  const codePoint = decimal ? Number(decimal[1]) : hex ? Number.parseInt(hex[1] ?? "", 16) : NaN;
  if (!Number.isInteger(codePoint) || !isValidXmlCodePoint(codePoint)) {
    throw new DocxImportError(
      "invalid_xml",
      `Unsupported or invalid XML entity: &${entity};`,
      partName,
    );
  }
  return String.fromCodePoint(codePoint);
}

function validateXmlCharacters(value: string, partName: string): void {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (!isValidXmlCodePoint(codePoint)) {
      throw new DocxImportError("invalid_xml", "XML contains a forbidden character", partName);
    }
  }
}

function isValidXmlCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

export function elementChildren(element: XmlElement | undefined): XmlElement[] {
  return element?.children.filter((child): child is XmlElement => child.type === "element") ?? [];
}

export function children(element: XmlElement | undefined, name: string): XmlElement[] {
  return elementChildren(element).filter((child) => child.localName === name);
}

export function firstChild(element: XmlElement | undefined, name: string): XmlElement | undefined {
  return elementChildren(element).find((child) => child.localName === name);
}

export function singletonChild(
  element: XmlElement | undefined,
  name: string,
  label: string,
): XmlElement | undefined {
  let match: XmlElement | undefined;
  for (const child of elementChildren(element)) {
    if (child.localName !== name) continue;
    if (match) throw new DocxImportError("invalid_package", `${label} repeats ${name}`);
    match = child;
  }
  return match;
}

export function assertUniqueChildNames(element: XmlElement | undefined, label: string): void {
  const seen = new Set<string>();
  for (const child of elementChildren(element)) {
    if (seen.has(child.localName)) {
      throw new DocxImportError("invalid_package", `${label} repeats ${child.localName}`);
    }
    seen.add(child.localName);
  }
}

export function lastDescendant(element: XmlElement, name: string): XmlElement | undefined {
  let match: XmlElement | undefined;
  const stack = [element];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.localName === name) match = current;
    const nested = elementChildren(current);
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      const child = nested[index];
      if (child) stack.push(child);
    }
  }
  return match;
}

export function onlyElement(element: XmlElement, name: string, partName: string): XmlElement {
  const matches = children(element, name);
  if (matches.length !== 1)
    throw new DocxImportError("invalid_package", `Expected exactly one ${name} element`, partName);
  return matches[0] as XmlElement;
}

export function attribute(element: XmlElement | undefined, name: string): string | undefined {
  return prefixedAttribute(element, "w", name);
}

export function requiredAttribute(element: XmlElement, name: string, partName: string): string {
  const value = attribute(element, name);
  if (value === undefined || value === "")
    throw new DocxImportError("invalid_package", `Missing required ${name} attribute`, partName);
  return value;
}

export function prefixedAttribute(
  element: XmlElement | undefined,
  prefix: string,
  name: string,
): string | undefined {
  return element?.attributes.get(`${prefix}:${name}`);
}

export function requiredPrefixedAttribute(
  element: XmlElement,
  prefix: string,
  name: string,
  partName: string,
): string {
  const value = prefixedAttribute(element, prefix, name);
  if (value === undefined || value === "") {
    throw new DocxImportError(
      "invalid_package",
      `Missing required ${prefix}:${name} attribute`,
      partName,
    );
  }
  return value;
}

export function exactAttribute(element: XmlElement | undefined, name: string): string | undefined {
  return element?.attributes.get(name);
}

export function requiredExactAttribute(
  element: XmlElement,
  name: string,
  partName: string,
): string {
  const value = exactAttribute(element, name);
  if (value === undefined || value === "")
    throw new DocxImportError("invalid_package", `Missing required ${name} attribute`, partName);
  return value;
}

export function assertExactAttributes(
  element: XmlElement,
  allowed: ReadonlySet<string>,
  partName: string,
): void {
  for (const name of element.attributes.keys()) {
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    if (!allowed.has(name))
      throw new DocxImportError("invalid_package", `Unexpected attribute: ${name}`, partName);
  }
}

export function requireLeafElement(element: XmlElement, partName: string): void {
  for (const child of element.children) {
    if (child.type === "element" || !isXmlWhitespace(child.value)) {
      throw new DocxImportError(
        "invalid_package",
        "Package declaration element must be empty",
        partName,
      );
    }
  }
}

export function textContent(element: XmlElement): string {
  let output = "";
  const stack: XmlNode[] = [...element.children].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) break;
    if (node.type === "text") output += node.value;
    else {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child) stack.push(child);
      }
    }
  }
  return output;
}

export function requireLocalName(element: XmlElement, expected: string, partName: string): void {
  if (element.localName !== expected)
    throw new DocxImportError("invalid_package", `Expected ${expected} root element`, partName);
}

function requireDefaultNamespace(element: XmlElement, expected: string, partName: string): void {
  if (element.attributes.get("xmlns") !== expected) {
    throw new DocxImportError(
      "invalid_package",
      "Unexpected or missing XML default namespace",
      partName,
    );
  }
}

export function requireDefaultNamespaceTree(
  root: XmlElement,
  expected: string,
  partName: string,
): void {
  requireDefaultNamespace(root, expected, partName);
  const stack = [root];
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element) break;
    if (element.name.includes(":"))
      throw new DocxImportError(
        "invalid_package",
        `Prefixed element is forbidden in this package part: ${element.name}`,
        partName,
      );
    const rebound = element.attributes.get("xmlns");
    if (rebound !== undefined && rebound !== expected)
      throw new DocxImportError("invalid_package", "Default XML namespace is rebound", partName);
    for (const child of elementChildren(element)) stack.push(child);
  }
}

function requirePrefixedNamespace(
  element: XmlElement,
  prefix: string,
  expected: string,
  partName: string,
): void {
  if (element.attributes.get(`xmlns:${prefix}`) !== expected) {
    throw new DocxImportError(
      "unsupported_feature",
      `Unsupported ${prefix} XML namespace`,
      partName,
    );
  }
}

export function requireWordNamespace(root: XmlElement, partName: string): void {
  requirePrefixedNamespaceTree(root, "w", WORDPROCESSINGML_NAMESPACE, partName);
}

export function requirePrefixedNamespaceTree(
  root: XmlElement,
  prefix: string,
  expected: string,
  partName: string,
): void {
  requirePrefixedNamespace(root, prefix, expected, partName);
  validateKnownNamespaceBindings(root, partName);
  const stack = [root];
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element) break;
    if (!element.name.startsWith(`${prefix}:`)) {
      throw new DocxImportError(
        "unsupported_feature",
        `Unsupported namespaced Word content: ${element.name}`,
        partName,
      );
    }
    const rebound = element.attributes.get(`xmlns:${prefix}`);
    if (rebound !== undefined && rebound !== expected) {
      throw new DocxImportError("invalid_package", `${prefix} XML namespace is rebound`, partName);
    }
    for (const child of elementChildren(element))
      if (!isLigatureSetting(child, element)) stack.push(child);
  }
}

/** The one setting of a newer Word version that text formatting may hold. */
function isLigatureSetting(element: XmlElement, parent: XmlElement): boolean {
  return (
    element.name === "w14:ligatures" &&
    parent.name === "w:rPr" &&
    elementChildren(element).length === 0
  );
}

const KNOWN_XML_NAMESPACES = new Map<string, string>([
  ["xml", "http://www.w3.org/XML/1998/namespace"],
  ["w", WORDPROCESSINGML_NAMESPACE],
  ["r", "http://schemas.openxmlformats.org/officeDocument/2006/relationships"],
  ["w14", "http://schemas.microsoft.com/office/word/2010/wordml"],
  ["w15", COMMENTS_EXTENDED_NAMESPACE],
]);

function validateNamespaceWellFormedness(root: XmlElement, partName: string): void {
  const xmlNamespace = KNOWN_XML_NAMESPACES.get("xml") as string;
  const bindings = new Map<string, string>([["xml", xmlNamespace]]);
  const visit = (element: XmlElement): void => {
    const changes: Array<{ prefix: string; previous?: string }> = [];
    const defaultNamespace = element.attributes.get("xmlns");
    if (defaultNamespace === xmlNamespace || defaultNamespace === "http://www.w3.org/2000/xmlns/") {
      throw new DocxImportError(
        "invalid_xml",
        "Default namespace uses a reserved XML namespace",
        partName,
      );
    }
    for (const [name, value] of element.attributes) {
      if (!name.startsWith("xmlns:")) continue;
      const prefix = name.slice(6);
      if (prefix === "xmlns" || value.length === 0 || value === "http://www.w3.org/2000/xmlns/") {
        throw new DocxImportError("invalid_xml", "Invalid XML namespace declaration", partName);
      }
      if ((prefix === "xml") !== (value === xmlNamespace)) {
        throw new DocxImportError("invalid_xml", "The xml namespace is reserved", partName);
      }
      const previous = bindings.get(prefix);
      changes.push(stripUndefined({ prefix, previous }));
      bindings.set(prefix, value);
    }
    const elementSeparator = element.name.indexOf(":");
    if (elementSeparator >= 0 && !bindings.has(element.name.slice(0, elementSeparator))) {
      throw new DocxImportError(
        "invalid_xml",
        "Element uses an undeclared namespace prefix",
        partName,
      );
    }
    for (const name of element.attributes.keys()) {
      if (name === "xmlns" || name.startsWith("xmlns:")) continue;
      const separator = name.indexOf(":");
      if (separator >= 0 && !bindings.has(name.slice(0, separator))) {
        throw new DocxImportError(
          "invalid_xml",
          "Attribute uses an undeclared namespace prefix",
          partName,
        );
      }
    }
    for (const child of elementChildren(element)) visit(child);
    for (let index = changes.length - 1; index >= 0; index -= 1) {
      const change = changes[index];
      if (!change) continue;
      if (change.previous === undefined) bindings.delete(change.prefix);
      else bindings.set(change.prefix, change.previous);
    }
  };
  visit(root);
}

function validateKnownNamespaceBindings(root: XmlElement, partName: string): void {
  const bindings = new Map<string, string>([["xml", KNOWN_XML_NAMESPACES.get("xml") as string]]);
  const visit = (element: XmlElement): void => {
    const changes: Array<{ prefix: string; previous?: string }> = [];
    for (const [name, value] of element.attributes) {
      if (!name.startsWith("xmlns:")) continue;
      const declaredPrefix = name.slice(6);
      const previous = bindings.get(declaredPrefix);
      changes.push(stripUndefined({ prefix: declaredPrefix, previous }));
      const expected = KNOWN_XML_NAMESPACES.get(declaredPrefix);
      if (expected !== undefined && value !== expected) {
        throw new DocxImportError(
          "invalid_package",
          `Known namespace ${declaredPrefix} is rebound`,
          partName,
        );
      }
      bindings.set(declaredPrefix, value);
    }
    for (const name of element.attributes.keys()) {
      if (name === "xmlns" || name.startsWith("xmlns:")) continue;
      const separator = name.indexOf(":");
      if (separator < 0) continue;
      const attributePrefix = name.slice(0, separator);
      const expected = KNOWN_XML_NAMESPACES.get(attributePrefix);
      if (!bindings.has(attributePrefix)) {
        throw new DocxImportError(
          "invalid_package",
          `Attribute uses an unbound ${attributePrefix} namespace`,
          partName,
        );
      }
      if (expected !== undefined && bindings.get(attributePrefix) !== expected) {
        throw new DocxImportError(
          "invalid_package",
          `Attribute uses an unbound ${attributePrefix} namespace`,
          partName,
        );
      }
    }
    for (const child of elementChildren(element)) visit(child);
    for (let index = changes.length - 1; index >= 0; index -= 1) {
      const change = changes[index];
      if (!change) continue;
      if (change.previous === undefined) bindings.delete(change.prefix);
      else bindings.set(change.prefix, change.previous);
    }
  };
  visit(root);
}

function localName(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1);
}
