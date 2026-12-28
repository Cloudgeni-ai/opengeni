import type { CodemodeAnswer } from "@opengeni/db";
import {
  readCompressedJsonLines,
  writeCompressedJsonLines,
  type WorkspaceArchiveSpool,
} from "@opengeni/storage";

/**
 * A file with the answers of one chat's finished code calls: a header line, one
 * line per answer and a last line with their number, compressed. An answer
 * stands there as PostgreSQL's own text for it, so it is compared and put back
 * without being parsed.
 */
const HEADER = '{"format":"opengeni.code-call-answers","version":1}';

/** Answers handed on together: enough to be quick, never much in memory. */
const PAGE_ANSWERS = 200;
const PAGE_CHARS = 4 * 1024 * 1024;

const LINE = /^\{"id":"([0-9a-f-]{36})","codec":(null|\d{1,3}),"result":/u;

export async function writeCodemodeAnswerFile(
  path: string,
  answers: Iterable<CodemodeAnswer> | AsyncIterable<CodemodeAnswer>,
): Promise<WorkspaceArchiveSpool> {
  return await writeCompressedJsonLines(path, async (write) => {
    await write(HEADER);
    let count = 0;
    for await (const { id, codec, answer } of answers) {
      await write(`{"id":"${id}","codec":${codec},"result":${answer}}`);
      count += 1;
    }
    await write(`{"end":true,"answers":${count}}`);
  });
}

/** Every answer in the file; throws when it is cut short or something else. */
export async function* readCodemodeAnswerFile(path: string): AsyncGenerator<CodemodeAnswer> {
  let lines = 0;
  let count = 0;
  let end: string | null = null;
  for await (const line of readCompressedJsonLines(path)) {
    lines += 1;
    if (lines === 1) {
      if (line !== HEADER) throw new Error("not a file with code call answers");
      continue;
    }
    if (end !== null) throw new Error("code call answer file goes on after its end");
    const match = LINE.exec(line);
    if (!match) {
      end = line;
      continue;
    }
    count += 1;
    yield {
      id: match[1]!,
      codec: match[2] === "null" ? null : Number(match[2]),
      answer: line.slice(match[0].length, -1),
    };
  }
  if (end !== `{"end":true,"answers":${count}}`) {
    throw new Error("code call answer file is incomplete");
  }
}

export async function* codemodeAnswerPages(
  answers: AsyncIterable<CodemodeAnswer>,
): AsyncGenerator<CodemodeAnswer[]> {
  let page: CodemodeAnswer[] = [];
  let chars = 0;
  for await (const answer of answers) {
    page.push(answer);
    chars += answer.answer.length;
    if (page.length < PAGE_ANSWERS && chars < PAGE_CHARS) continue;
    yield page;
    page = [];
    chars = 0;
  }
  if (page.length > 0) yield page;
}
