import { DocxImportError } from "./contract";

export const COMMENTS_EXTENDED_NAMESPACE = "http://schemas.microsoft.com/office/word/2012/wordml";

export const FALSE_VALUES = new Set(["0", "false", "off", "no"]);

const TRUE_VALUES = new Set(["1", "true", "on", "yes"]);

export function parseBooleanLexical(value: string): boolean {
  const normalized = value.toLowerCase();
  if (FALSE_VALUES.has(normalized)) return false;
  if (TRUE_VALUES.has(normalized)) return true;
  throw new DocxImportError("invalid_package", "OOXML boolean value is invalid");
}

export function twipsToPt(value: number): number {
  return value / 20;
}

export function stripUndefined<T extends object>(value: object): T {
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return value as T;
}

export function decodeUtf8(bytes: Uint8Array, description: string, partName?: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DocxImportError(
      partName ? "invalid_xml" : "invalid_zip",
      `${description} is not valid UTF-8`,
      partName,
    );
  }
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
