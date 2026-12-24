import { totalmem } from "node:os";
import type { LiteParseOptions } from "@opengeni/documents";

const MIB = 1024 * 1024;
/** Left for the API itself, which keeps serving requests while a file is read. */
const API_OWN_BYTES = 1_024 * MIB;
const MIN_READING_BYTES = 512 * MIB;

/** What the container (or else the machine) leaves for reading one file. */
export function documentReadingBytes(
  container: number | undefined = process.constrainedMemory?.(),
  machine: number = totalmem(),
): number {
  // No limit is reported as nothing, zero or more than the machine has.
  const memory = container ? Math.min(container, machine) : machine;
  return Math.max(MIN_READING_BYTES, memory - API_OWN_BYTES);
}

/**
 * An API that includes the parser reads one file at a time, so the file's share
 * is everything there is to give and needs no further accounting.
 */
export function apiDocumentParserOptions(): LiteParseOptions {
  return {
    oneAtATime: true,
    memory: { totalBytes: documentReadingBytes(), take: async () => () => undefined },
  };
}

/** Indexing inside the API holds its request, so a file waits a while before it is refused. */
export const API_INDEXING_WAIT = {
  milliseconds: 5 * 60_000,
  inLine: 20,
  inLinePerWorkspace: 20,
};
