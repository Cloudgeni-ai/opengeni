import type { StoredToolCall } from "@opengeni/db";
import type { WorkspaceArchiveSpool } from "@opengeni/storage";
import {
  type CountedLines,
  pagesByText,
  readCountedLines,
  writeCountedLines,
} from "./counted-lines";

/** A file with whole payloads of one chat's tool calls. */
const FORMAT: CountedLines = {
  header: '{"format":"opengeni.session-tool-calls","version":1}',
  noun: "calls",
};

const LINE = /^\{"sequence":(\d{1,10}),"codec":(null|\d{1,3}),"payload":/u;

export async function writeSessionToolCallFile(
  path: string,
  calls: Iterable<StoredToolCall> | AsyncIterable<StoredToolCall>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCountedLines(
    path,
    FORMAT,
    (async function* () {
      for await (const { sequence, codec, payload } of calls) {
        yield `{"sequence":${sequence},"codec":${codec},"payload":${payload}}`;
      }
    })(),
  );
}

/** Every call in the file; throws when it is cut short or something else. */
export async function* readSessionToolCallFile(path: string): AsyncGenerator<StoredToolCall> {
  for await (const line of readCountedLines(path, FORMAT)) {
    const match = LINE.exec(line);
    if (!match) throw new Error("file with tool calls holds something else");
    yield {
      sequence: Number(match[1]),
      codec: match[2] === "null" ? null : Number(match[2]),
      payload: line.slice(match[0].length, -1),
    };
  }
}

export const sessionToolCallPages = (calls: AsyncIterable<StoredToolCall>) =>
  pagesByText(calls, (call) => call.payload);
