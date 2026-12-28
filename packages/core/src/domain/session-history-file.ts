import type { StoredHistoryItem } from "@opengeni/db";
import type { WorkspaceArchiveSpool } from "@opengeni/storage";
import {
  type CountedLines,
  pagesByText,
  readCountedLines,
  writeCountedLines,
} from "./counted-lines";

/** A file with items of one chat's model history. */
const FORMAT: CountedLines = {
  header: '{"format":"opengeni.session-history","version":1}',
  noun: "items",
};

const LINE = /^\{"id":"([0-9a-f-]{36})","codec":(null|\d{1,3}),"item":/u;

export async function writeSessionHistoryFile(
  path: string,
  items: Iterable<StoredHistoryItem> | AsyncIterable<StoredHistoryItem>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCountedLines(
    path,
    FORMAT,
    (async function* () {
      for await (const { id, codec, item } of items) {
        yield `{"id":"${id}","codec":${codec},"item":${item}}`;
      }
    })(),
  );
}

/** Every item in the file; throws when it is cut short or something else. */
export async function* readSessionHistoryFile(path: string): AsyncGenerator<StoredHistoryItem> {
  for await (const line of readCountedLines(path, FORMAT)) {
    const match = LINE.exec(line);
    if (!match) throw new Error("file with model history holds something else");
    yield {
      id: match[1]!,
      codec: match[2] === "null" ? null : Number(match[2]),
      item: line.slice(match[0].length, -1),
    };
  }
}

export const sessionHistoryPages = (items: AsyncIterable<StoredHistoryItem>) =>
  pagesByText(items, (item) => item.item);
