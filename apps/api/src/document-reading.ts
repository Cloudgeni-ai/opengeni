import { totalmem } from "node:os";
import { FairTurns, type LiteParseOptions } from "@opengeni/documents";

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
 * Each file read or imported in its own process may use all of
 * `documentReadingBytes`, so the API runs one of them at a time.
 */
export const apiFileTurns = new FairTurns(1);

/** The longest a file read or import that holds its request waits for that turn. */
const REQUEST_WAIT_MS = 45_000;

/** An API that includes the parser reads one file at a time, in turn with its imports. */
export function apiDocumentParserOptions(): LiteParseOptions {
  return {
    oneAtATime: true,
    memory: {
      totalBytes: documentReadingBytes(),
      waitMilliseconds: REQUEST_WAIT_MS,
      take: (_bytes, signal) =>
        new Promise((granted, refused) => {
          apiFileTurns
            .run("documents", { signal }, () => new Promise<void>((done) => granted(() => done())))
            .catch(refused);
        }),
    },
  };
}

/** Indexing inside the API holds its request, so a file waits a while before it is refused. */
export const API_INDEXING_WAIT = {
  milliseconds: 5 * 60_000,
  inLine: 20,
  inLinePerWorkspace: 20,
};

/** An Office import holds its request too, and an import and its wait must end before that does. */
export const API_IMPORT_WAIT = { milliseconds: REQUEST_WAIT_MS, inLine: 50, inLinePerKey: 20 };
