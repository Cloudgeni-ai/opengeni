import type { FileAsset } from "@opengeni/contracts";
import {
  DEFAULT_DOCUMENT_CHUNK_OVERLAP,
  DEFAULT_DOCUMENT_CHUNK_SIZE,
  DEFAULT_DOCUMENT_PARSER,
} from "./limits";
import { decodeDocumentText } from "./text-decoding";
import type { DocumentChunk, ParsedDocument } from "./types";

export type DocumentParser = {
  name: string;
  parse: (bytes: Uint8Array, file: FileAsset) => Promise<ParsedDocument>;
};

export type DocumentChunker = {
  chunk: (parsed: ParsedDocument, file: FileAsset) => DocumentChunk[];
};

export class LiteParseDocumentParser implements DocumentParser {
  readonly name = DEFAULT_DOCUMENT_PARSER;
  private parseQueue: Promise<void> = Promise.resolve();

  async parse(bytes: Uint8Array, file: FileAsset): Promise<ParsedDocument> {
    const text = isTextLike(file)
      ? decodeDocumentText(bytes, file.contentType)
      : await this.parseWithLiteParse(bytes);
    if (!text.trim()) {
      throw new Error(`Parsed document is empty: ${file.filename}`);
    }
    return {
      text,
      metadata: {
        parser: this.name,
        filename: file.filename,
        contentType: file.contentType,
      },
    };
  }

  private async parseWithLiteParse(bytes: Uint8Array): Promise<string> {
    return await this.enqueueParse(async () => {
      const { LiteParse } = await import("@llamaindex/liteparse");
      const parser = new LiteParse({ ocrEnabled: true, numWorkers: 1, quiet: true });
      try {
        const result = await parser.parse(Buffer.from(bytes));
        return typeof result?.text === "string" ? result.text : "";
      } catch (error) {
        // Source code and configuration often arrive without a text type.
        const plain = unsupportedFormat(error) ? plainText(bytes) : null;
        if (plain === null) throw error;
        return plain;
      }
    });
  }

  private async enqueueParse<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.parseQueue;
    let release: () => void = () => undefined;
    this.parseQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export class RecursiveTextChunker implements DocumentChunker {
  constructor(
    private readonly maxChars = DEFAULT_DOCUMENT_CHUNK_SIZE,
    private readonly overlapChars = DEFAULT_DOCUMENT_CHUNK_OVERLAP,
  ) {
    if (overlapChars >= maxChars) {
      throw new Error("document chunk overlap must be smaller than chunk size");
    }
  }

  chunk(parsed: ParsedDocument, file: FileAsset): DocumentChunk[] {
    return chunkText(parsed.text, this.maxChars, this.overlapChars).map((text, index) => ({
      text,
      metadata: {
        ...parsed.metadata,
        filename: file.filename,
        contentType: file.contentType,
        chunkIndex: index,
      },
    }));
  }
}

export function chunkText(
  text: string,
  maxChars = DEFAULT_DOCUMENT_CHUNK_SIZE,
  overlapChars = DEFAULT_DOCUMENT_CHUNK_OVERLAP,
): string[] {
  if (overlapChars >= maxChars) {
    throw new Error("chunk overlap must be smaller than chunk size");
  }
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of paragraphs.length > 0 ? paragraphs : [normalized.replace(/\s+/g, " ")]) {
    for (const part of splitOversizedText(paragraph, maxChars)) {
      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length <= maxChars) {
        current = `${current} ${part}`;
      } else {
        chunks.push(current);
        current = withOverlap(current, overlapChars, part, maxChars);
      }
    }
  }
  if (current) chunks.push(current);
  return chunks.map((chunk) => chunk.trim()).filter(Boolean);
}

function unsupportedFormat(error: unknown): boolean {
  return error instanceof Error && error.message.includes("unsupported file format");
}

function plainText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function isTextLike(file: FileAsset): boolean {
  const contentType = file.contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const filename = file.filename.toLowerCase();
  return (
    contentType.startsWith("text/") ||
    contentType === "application/json" ||
    contentType === "application/xml" ||
    contentType === "application/x-yaml" ||
    contentType === "application/yaml" ||
    contentType === "message/rfc822" ||
    filename.endsWith(".txt") ||
    filename.endsWith(".log") ||
    filename.endsWith(".md") ||
    filename.endsWith(".markdown") ||
    filename.endsWith(".json") ||
    filename.endsWith(".yaml") ||
    filename.endsWith(".yml") ||
    filename.endsWith(".csv") ||
    filename.endsWith(".tsv") ||
    filename.endsWith(".xml") ||
    filename.endsWith(".html") ||
    filename.endsWith(".htm") ||
    filename.endsWith(".eml")
  );
}

function splitOversizedText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const out: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars + 1);
    const breakAt = Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
      window.lastIndexOf("; "),
      window.lastIndexOf(", "),
      window.lastIndexOf(" "),
    );
    const end = breakAt > Math.floor(maxChars * 0.5) ? breakAt + 1 : maxChars;
    out.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trim();
  }
  if (remaining) out.push(remaining);
  return out;
}

function withOverlap(
  previous: string,
  overlapChars: number,
  next: string,
  maxChars: number,
): string {
  if (overlapChars <= 0) return next;
  const overlap = previous
    .slice(Math.max(0, previous.length - overlapChars))
    .replace(/^\S+\s+/, "")
    .trim();
  const candidate = overlap ? `${overlap} ${next}` : next;
  return candidate.length <= maxChars ? candidate : next;
}
