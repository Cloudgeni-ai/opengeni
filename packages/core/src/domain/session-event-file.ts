import type { StoredSessionEvent } from "@opengeni/db";
import type { WorkspaceArchiveSpool } from "@opengeni/storage";
import {
  type CountedLines,
  pagesByText,
  readCountedLines,
  writeCountedLines,
} from "./counted-lines";

/** A file with events of one chat, each as its whole row. */
const FORMAT: CountedLines = {
  header: '{"format":"opengeni.session-events","version":1}',
  noun: "events",
};

const LINE = /^\{"sequence":(\d{1,10}),"row":/u;

export async function writeSessionEventFile(
  path: string,
  events: Iterable<StoredSessionEvent> | AsyncIterable<StoredSessionEvent>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCountedLines(
    path,
    FORMAT,
    (async function* () {
      for await (const { sequence, row } of events) yield `{"sequence":${sequence},"row":${row}}`;
    })(),
  );
}

/** Every event in the file; throws when it is cut short or something else. */
export async function* readSessionEventFile(path: string): AsyncGenerator<StoredSessionEvent> {
  for await (const line of readCountedLines(path, FORMAT)) {
    const match = LINE.exec(line);
    if (!match) throw new Error("file with events holds something else");
    yield { sequence: Number(match[1]), row: line.slice(match[0].length, -1) };
  }
}

export const sessionEventPages = (events: AsyncIterable<StoredSessionEvent>) =>
  pagesByText(events, (event) => event.row);
