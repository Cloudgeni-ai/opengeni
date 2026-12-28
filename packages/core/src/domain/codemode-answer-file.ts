import type { CodemodeAnswer } from "@opengeni/db";
import type { WorkspaceArchiveSpool } from "@opengeni/storage";
import {
  type CountedLines,
  pagesByText,
  readCountedLines,
  writeCountedLines,
} from "./counted-lines";

/** A file with the answers of one chat's finished code calls. */
const FORMAT: CountedLines = {
  header: '{"format":"opengeni.code-call-answers","version":1}',
  noun: "answers",
};

const LINE = /^\{"id":"([0-9a-f-]{36})","codec":(null|\d{1,3}),"result":/u;

export async function writeCodemodeAnswerFile(
  path: string,
  answers: Iterable<CodemodeAnswer> | AsyncIterable<CodemodeAnswer>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCountedLines(
    path,
    FORMAT,
    (async function* () {
      for await (const { id, codec, answer } of answers) {
        yield `{"id":"${id}","codec":${codec},"result":${answer}}`;
      }
    })(),
  );
}

/** Every answer in the file; throws when it is cut short or something else. */
export async function* readCodemodeAnswerFile(path: string): AsyncGenerator<CodemodeAnswer> {
  for await (const line of readCountedLines(path, FORMAT)) {
    const match = LINE.exec(line);
    if (!match) throw new Error("file with answers holds something else");
    yield {
      id: match[1]!,
      codec: match[2] === "null" ? null : Number(match[2]),
      answer: line.slice(match[0].length, -1),
    };
  }
}

export const codemodeAnswerPages = (answers: AsyncIterable<CodemodeAnswer>) =>
  pagesByText(answers, (answer) => answer.answer);
