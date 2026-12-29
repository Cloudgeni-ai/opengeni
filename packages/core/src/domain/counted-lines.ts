import {
  readCompressedJsonLines,
  writeCompressedJsonLines,
  type WorkspaceArchiveSpool,
} from "@opengeni/storage";

/**
 * A compressed file with rows that left the database: a header line that names
 * its format, one line per row and a last line with their number. Rows stand
 * there as PostgreSQL's own text, so they are compared and put back without
 * being parsed. `noun` names the rows, in the last line and in errors.
 */
export type CountedLines = { header: string; noun: string };

/** Rows handed on together: enough to be quick, never much in memory. */
const PAGE_ROWS = 200;
const PAGE_CHARS = 4 * 1024 * 1024;

export async function writeCountedLines(
  path: string,
  format: CountedLines,
  lines: Iterable<string> | AsyncIterable<string>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCompressedJsonLines(path, async (write) => {
    await write(format.header);
    let count = 0;
    for await (const line of lines) {
      await write(line);
      count += 1;
    }
    await write(`{"end":true,"${format.noun}":${count}}`);
  });
}

/** Every row's line; throws when the file is cut short or something else. */
export async function* readCountedLines(
  path: string,
  format: CountedLines,
): AsyncGenerator<string> {
  let started = false;
  let count = 0;
  let end: string | null = null;
  for await (const line of readCompressedJsonLines(path)) {
    if (!started) {
      if (line !== format.header) throw new Error(`not a file with ${format.noun}`);
      started = true;
      continue;
    }
    if (end !== null) throw new Error(`file with ${format.noun} goes on after its end`);
    if (line.startsWith('{"end":')) {
      end = line;
      continue;
    }
    count += 1;
    yield line;
  }
  if (end !== `{"end":true,"${format.noun}":${count}}`) {
    throw new Error(`file with ${format.noun} is incomplete`);
  }
}

export async function* pagesByText<T>(
  rows: AsyncIterable<T>,
  textOf: (row: T) => string,
): AsyncGenerator<T[]> {
  let page: T[] = [];
  let chars = 0;
  for await (const row of rows) {
    page.push(row);
    chars += textOf(row).length;
    if (page.length < PAGE_ROWS && chars < PAGE_CHARS) continue;
    yield page;
    page = [];
    chars = 0;
  }
  if (page.length > 0) yield page;
}
