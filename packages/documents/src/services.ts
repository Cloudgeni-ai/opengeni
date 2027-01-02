import type { Settings } from "@opengeni/config";
import { createDocumentCurator } from "./curation";
import { createDocumentEmbedder } from "./embedding";
import { DEFAULT_DOCUMENT_CHUNK_OVERLAP, DEFAULT_DOCUMENT_CHUNK_SIZE } from "./limits";
import {
  type DocumentChunker,
  type DocumentParser,
  LiteParseDocumentParser,
  type LiteParseOptions,
  RecursiveTextChunker,
} from "./parsing";
import type { DocumentCurator, DocumentEmbedder } from "./types";

export type DocumentServices = {
  parser: DocumentParser;
  chunker: DocumentChunker;
  embedder: DocumentEmbedder;
  /** Optional: names/summarizes/categorizes dropped documents during indexing. */
  curator?: DocumentCurator | undefined;
};

export function createDocumentServices(
  settings?: Settings,
  overrides: Partial<DocumentServices> = {},
  parserOptions?: LiteParseOptions,
): DocumentServices {
  return {
    parser:
      overrides.parser ??
      new LiteParseDocumentParser({
        ocrLanguages: settings?.documentOcrLanguages,
        ...parserOptions,
      }),
    chunker:
      overrides.chunker ??
      new RecursiveTextChunker(
        settings?.documentChunkSize ?? DEFAULT_DOCUMENT_CHUNK_SIZE,
        settings?.documentChunkOverlap ?? DEFAULT_DOCUMENT_CHUNK_OVERLAP,
      ),
    embedder: overrides.embedder ?? createDocumentEmbedder(settings),
    curator: overrides.curator ?? createDocumentCurator(settings),
  };
}
