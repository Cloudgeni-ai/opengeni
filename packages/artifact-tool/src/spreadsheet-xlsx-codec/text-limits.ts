import { boundedUtf8ByteLength } from "../raster-image";
import { securityError } from "./package-parts";

/** Characters of all copies of a cell text after the first, whether the file shares them or not. */
const MAX_REPEATED_CELL_CHARACTERS = 32_000_000;
/** The same for data validation rules, which ordinary drop-down columns repeat on every row. */
const MAX_REPEATED_RULE_CHARACTERS = 128_000_000;
/** UTF-8 bytes of all cell text, first copies included. */
const MAX_CELL_TEXT_BYTES = 64 * 1024 * 1024;
/** The same for data validation rules. */
const MAX_RULE_TEXT_BYTES = 128 * 1024 * 1024;

export type TextSize = { characters: number; bytes: number };

/**
 * The editor holds a copy of a text for each cell that uses it. This caps those
 * copies for one workbook, separately for cell values and data validation rules.
 */
export class ImportedTextLimits {
  private readonly maxRepeatedCharacters: number;
  private readonly maxBytes: number;
  private repeatedCharacters = 0;
  private bytes = 0;

  constructor(private readonly content: "cells" | "data validation rules") {
    const cells = content === "cells";
    this.maxRepeatedCharacters = cells
      ? MAX_REPEATED_CELL_CHARACTERS
      : MAX_REPEATED_RULE_CHARACTERS;
    this.maxBytes = cells ? MAX_CELL_TEXT_BYTES : MAX_RULE_TEXT_BYTES;
  }

  bytesOf(text: string): number {
    return boundedUtf8ByteLength(text, this.maxBytes);
  }

  add(repeatedCharacters: number, bytes: number): void {
    this.repeatedCharacters += repeatedCharacters;
    if (this.repeatedCharacters > this.maxRepeatedCharacters) {
      throw securityError(
        `This workbook is too large: its ${this.content} repeat too much text`,
        "limit-exceeded",
      );
    }
    this.bytes += bytes;
    if (this.bytes > this.maxBytes) {
      throw securityError(
        `This workbook is too large: its ${this.content} hold too much text`,
        "limit-exceeded",
      );
    }
  }
}
