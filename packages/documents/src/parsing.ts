import type { FileAsset } from "@opengeni/contracts";
import {
  DEFAULT_DOCUMENT_CHUNK_OVERLAP,
  DEFAULT_DOCUMENT_CHUNK_SIZE,
  DEFAULT_DOCUMENT_PARSER,
} from "./limits";
import { decodeDocumentText } from "./text-decoding";
import { FairTurns, type TurnWait } from "./fair-turns";
import {
  type DocumentParserMemory,
  DocumentReadWaitingError,
  fileReaderInstalled,
  readFileText,
} from "./file-text";
import type { DocumentChunk, ParsedDocument } from "./types";

/** How long a read waits for others, and how many files may wait with it. */
export type DocumentReadWait = {
  milliseconds: number;
  inLine: number;
  inLinePerWorkspace: number;
};

export type DocumentParseOptions = {
  signal?: AbortSignal | undefined;
  /** Without it, the file waits as long as it takes. */
  wait?: DocumentReadWait | undefined;
  /** The file already ran out of the ordinary share of memory. */
  large?: boolean | undefined;
};

/** What decides where a file waits: its workspace, and whether it is plain text. */
export type DocumentTurnFile = Pick<FileAsset, "workspaceId" | "filename" | "contentType">;

export type DocumentParser = {
  name: string;
  /** False when this process lacks what reading this file takes. Without it, every file is read. */
  readsHere?: (file: DocumentTurnFile) => boolean;
  /**
   * Runs `task`, which downloads and parses this file, once the parser has a
   * place for it. A wait that ends first rejects with `DocumentReadWaitingError`
   * and never starts the task.
   */
  turn?: <T>(
    file: DocumentTurnFile,
    options: DocumentParseOptions,
    task: () => Promise<T>,
  ) => Promise<T>;
  parse: (
    bytes: Uint8Array,
    file: FileAsset,
    options?: DocumentParseOptions,
  ) => Promise<ParsedDocument>;
};

export type DocumentChunker = {
  chunk: (parsed: ParsedDocument, file: FileAsset) => DocumentChunk[];
};

/** Files read at once in one process, at most one per workspace. */
const PARALLEL_FILES = 2;
const turns = /* @__PURE__ */ new FairTurns(PARALLEL_FILES);
/** For a process with other work to do: one file, and nobody waits in line. */
const oneAtATime = /* @__PURE__ */ new FairTurns(1);
const NO_WAIT: DocumentReadWait = { milliseconds: 0, inLine: 0, inLinePerWorkspace: 0 };

export type LiteParseOptions = {
  /** A memory budget the parser shares with this process's other heavy work. */
  memory?: DocumentParserMemory | undefined;
  /** Read one file at a time and refuse the rest at once, with a message to try again. */
  oneAtATime?: boolean | undefined;
  /** Languages to read scans and pictures in, as Tesseract names them: "nor+eng". */
  ocrLanguages?: string | undefined;
};

export class LiteParseDocumentParser implements DocumentParser {
  readonly name = DEFAULT_DOCUMENT_PARSER;

  constructor(private readonly options: LiteParseOptions = {}) {}

  readsHere(file: DocumentTurnFile): boolean {
    return isTextLike(file) || fileReaderInstalled();
  }

  async turn<T>(
    file: DocumentTurnFile,
    { signal, wait }: DocumentParseOptions,
    task: () => Promise<T>,
  ): Promise<T> {
    if (isTextLike(file)) return await task();
    const limit = wait ?? (this.options.oneAtATime ? NO_WAIT : undefined);
    const turnWait: TurnWait | undefined = limit && {
      milliseconds: limit.milliseconds,
      inLine: limit.inLine,
      inLinePerKey: limit.inLinePerWorkspace,
    };
    let started = false;
    try {
      return await (this.options.oneAtATime ? oneAtATime : turns).run(
        file.workspaceId ?? "",
        { signal, wait: turnWait },
        async () => {
          started = true;
          return await task();
        },
      );
    } catch (error) {
      if (started || !limit) throw error;
      throw new DocumentReadWaitingError({ cause: error });
    }
  }

  async parse(
    bytes: Uint8Array,
    file: FileAsset,
    options: DocumentParseOptions = {},
  ): Promise<ParsedDocument> {
    const text = isTextLike(file)
      ? decodeDocumentText(bytes, file.contentType)
      : await this.read(bytes, options);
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

  private async read(bytes: Uint8Array, options: DocumentParseOptions): Promise<string> {
    try {
      return await readFileText(bytes, {
        signal: options.signal,
        memory: this.options.memory,
        waitMilliseconds: options.wait?.milliseconds,
        large: options.large,
        ocrLanguages: this.options.ocrLanguages,
      });
    } catch (error) {
      // Source code and configuration often arrive without a text type.
      const plain = unsupportedFormat(error) ? plainText(bytes) : null;
      if (plain === null) throw error;
      return plain;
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

function isTextLike(file: Pick<FileAsset, "filename" | "contentType">): boolean {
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
