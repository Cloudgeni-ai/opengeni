import { boundedUtf8ByteLength } from "../raster-image";
import { securityError } from "./package-parts";

/** Characters of all copies of a text after the first, whether the file shares them or not. */
const MAX_REPEATED_CHARACTERS = 32_000_000;
/** UTF-8 bytes of all text, first copies included. */
const MAX_TEXT_BYTES = 64 * 1024 * 1024;

export type TextSize = { characters: number; bytes: number };

/**
 * The editor holds a copy of a text for each cell that uses it. This caps those
 * copies for one workbook: cell values and data validation rules together.
 */
export class ImportedTextLimits {
  private repeatedCharacters = 0;
  private bytes = 0;

  bytesOf(text: string): number {
    return boundedUtf8ByteLength(text, MAX_TEXT_BYTES);
  }

  add(repeatedCharacters: number, bytes: number): void {
    this.repeatedCharacters += repeatedCharacters;
    if (this.repeatedCharacters > MAX_REPEATED_CHARACTERS) {
      throw securityError(
        "This workbook is too large: its cells repeat too much text",
        "limit-exceeded",
      );
    }
    this.bytes += bytes;
    if (this.bytes > MAX_TEXT_BYTES) {
      throw securityError(
        "This workbook is too large: its cells hold too much text",
        "limit-exceeded",
      );
    }
  }
}
