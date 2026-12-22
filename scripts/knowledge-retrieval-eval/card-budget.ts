#!/usr/bin/env bun
/**
 * Compares Knowledge search card budgets on saved search responses. No
 * database, no provider: it reprojects responses that `run.ts` or `beir.ts`
 * wrote with `--save-responses`, once per candidate budget, and reports how
 * much of the relevant passage the model copy shows next to how large that
 * copy is.
 *
 *   bun scripts/knowledge-retrieval-eval/card-budget.ts --responses a.jsonl[,b.jsonl] \
 *     [--page 5] [--base <git ref>] [--candidate name=passage/snippet/more/response ...]
 *
 * Coverage counts only queries whose relevant entry is among the first
 * `--page` results, so it measures the card, not retrieval. The relevant text
 * is the expected range when the record has one (the synthetic corpus) and
 * otherwise the whole relevant entry (BEIR passages). Tokens are o200k_base
 * counts of the projected text.
 */
import { readFile } from "node:fs/promises";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import type { AttemptToolIdentity, AttemptToolResult } from "@opengeni/contracts";
import {
  KNOWLEDGE_CARD_BUDGET,
  projectKnowledgeToolResultForModel,
  type KnowledgeCardBudget,
} from "../../packages/runtime/src/knowledge-model-projection";
import {
  contractShownTexts,
  modelCardShownTexts,
  shownCharacters,
  type Range,
  type ShownText,
} from "./scoring";

type Project = (
  identity: AttemptToolIdentity,
  result: AttemptToolResult,
  budget?: KnowledgeCardBudget,
) => AttemptToolResult;

type Relevant = { entryId: string; content: string; range?: Range; answer?: string };
type ResponseRecord = {
  dataset: string;
  corpus?: number;
  /** The embedding size searched; absent or null where it does not apply (keyword). */
  dimensions?: number | null;
  mode: string;
  query: string;
  relevant: Relevant[];
  response: { entries: { id: string }[] } & Record<string, unknown>;
};

type Candidate = { name: string; budget: KnowledgeCardBudget | null };

const SEARCH: AttemptToolIdentity = { serverId: "opengeni", toolName: "knowledge_search" };

const DEFAULT_CANDIDATES: Candidate[] = [
  { name: "current", budget: KNOWLEDGE_CARD_BUDGET },
  ...[
    [400, 200, 120, 1_000_000],
    [600, 200, 120, 1_000_000],
    [1_200, 200, 120, 1_000_000],
    [1_200, 200, 120, 1_200],
    [1_200, 200, 120, 2_400],
    [1_200, 200, 120, 3_600],
    [1_200, 200, 120, 6_000],
    [1_200, 200, 300, 3_600],
    [1_200, 300, 120, 3_600],
  ].map(([passage, snippet, more, response]) => candidate(passage!, snippet!, more!, response!)),
];

function candidate(passage: number, snippet: number, more: number, response: number): Candidate {
  const cap = response >= 1_000_000 ? "no cap" : `cap ${response}`;
  return {
    name: `${passage}/${snippet}/${more}, ${cap}`,
    budget: {
      passageCodePoints: passage,
      snippetCodePoints: snippet,
      moreCodePoints: more,
      responseCodePoints: response,
    },
  };
}

function parseArgs(argv: string[]) {
  const options = {
    responses: [] as string[],
    page: 5,
    base: null as string | null,
    candidates: [] as Candidate[],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--responses") options.responses.push(...value.split(","));
    else if (flag === "--page") options.page = Number(value);
    else if (flag === "--base") options.base = value;
    else if (flag === "--candidate") {
      const [name, numbers] = value.split("=");
      const parts = (numbers ?? "").split("/").map(Number);
      if (!name || parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0))
        throw new Error("--candidate takes name=passage/snippet/more/response");
      options.candidates.push({ ...candidate(parts[0]!, parts[1]!, parts[2]!, parts[3]!), name });
    } else throw new Error(`unknown option ${flag}`);
  }
  if (!options.responses.length) throw new Error("--responses is required");
  return options;
}

/** The projection at a git revision, to measure the released cards exactly. */
async function projectionAt(ref: string): Promise<Project> {
  const read = Bun.spawnSync([
    "git",
    "show",
    `${ref}:packages/runtime/src/knowledge-model-projection.ts`,
  ]);
  if (read.exitCode !== 0) throw new Error(read.stderr.toString());
  const source = read.stdout
    .toString()
    .replace('"@opengeni/contracts"', JSON.stringify(import.meta.resolve("@opengeni/contracts")));
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const module = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
  return module.projectKnowledgeToolResultForModel as Project;
}

/** Characters of `range` that the shown texts cover. */
function coveredIn(range: Range, shown: readonly ShownText[]): number {
  const clipped = shown.flatMap((text) => {
    if (!text.range) return [];
    const start = Math.max(range.start, text.range.start);
    const end = Math.min(range.end, text.range.end);
    return end > start ? [{ text: "", range: { start, end } }] : [];
  });
  return shownCharacters(clipped);
}

/**
 * What one entry of a projected response shows. A projection can return the
 * complete contract (the "complete response" row, or a response the projection
 * left unchanged); its entries carry `revision`, and their excerpts and preview
 * are placed by the contract's own offsets, the preview at the start.
 */
function shownTexts(content: string, card: { id?: string }): ShownText[] {
  const revision = (card as { revision?: unknown }).revision;
  return revision && typeof revision === "object"
    ? contractShownTexts(content, card as Parameters<typeof contractShownTexts>[1])
    : modelCardShownTexts(content, card);
}

type Row = {
  candidate: string;
  questions: number;
  returned: number;
  halfShown: number;
  allShown: number;
  answerShown: number | null;
  chars: { median: number; p95: number; max: number };
  tokens: { median: number; p95: number; max: number };
  unlocated: number;
};

function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
}

function evaluate(
  name: string,
  records: ResponseRecord[],
  page: number,
  project: (result: AttemptToolResult) => AttemptToolResult,
): Row {
  let returned = 0;
  let half = 0;
  let all = 0;
  let answers = 0;
  let withAnswer = 0;
  let unlocated = 0;
  const chars: number[] = [];
  const tokens: number[] = [];
  for (const record of records) {
    const response = { ...record.response, entries: record.response.entries.slice(0, page) };
    const projected = project({ content: [{ type: "text", text: JSON.stringify(response) }] });
    const [content] = projected.content;
    const text = content?.type === "text" ? content.text : "";
    chars.push(text.length);
    tokens.push(encode(text).length);
    const cards = (JSON.parse(text) as { entries: { id?: string }[] }).entries;
    let best = 0;
    let answerShown = false;
    let found = false;
    for (const relevant of record.relevant) {
      const card = cards.find((item) => item.id === relevant.entryId);
      if (!card) continue;
      found = true;
      const shown = shownTexts(relevant.content, card);
      unlocated += shown.filter((item) => item.range === null).length;
      const range = relevant.range ?? { start: 0, end: relevant.content.length };
      best = Math.max(best, coveredIn(range, shown) / Math.max(1, range.end - range.start));
      if (relevant.answer)
        answerShown ||= shown.some(
          (item) =>
            item.range !== null &&
            item.range.start < range.end &&
            range.start < item.range.end &&
            item.text.includes(relevant.answer!),
        );
    }
    if (record.relevant.some((relevant) => relevant.answer)) withAnswer += found ? 1 : 0;
    if (!found) continue;
    returned += 1;
    if (best >= 0.5) half += 1;
    if (best >= 0.999) all += 1;
    if (answerShown) answers += 1;
  }
  const share = (count: number, of: number) => (of === 0 ? 0 : count / of);
  return {
    candidate: name,
    questions: records.length,
    returned,
    halfShown: share(half, returned),
    allShown: share(all, returned),
    answerShown: withAnswer ? share(answers, withAnswer) : null,
    chars: { median: quantile(chars, 0.5), p95: quantile(chars, 0.95), max: Math.max(0, ...chars) },
    tokens: {
      median: quantile(tokens, 0.5),
      p95: quantile(tokens, 0.95),
      max: Math.max(0, ...tokens),
    },
    unlocated,
  };
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

const options = parseArgs(process.argv.slice(2));
const records: ResponseRecord[] = [];
for (const file of options.responses)
  for (const line of (await readFile(file, "utf8")).split("\n"))
    if (line.trim()) records.push(JSON.parse(line) as ResponseRecord);

const groups = new Map<string, ResponseRecord[]>();
for (const record of records) {
  // One group per embedding size: a query searched at three sizes is three runs.
  const key = `${record.dataset}${record.corpus ? ` ${record.corpus}` : ""} ${record.mode}${
    record.dimensions ? ` ${record.dimensions} dimensions` : ""
  }`;
  groups.set(key, [...(groups.get(key) ?? []), record]);
}

const projections: { name: string; project: (result: AttemptToolResult) => AttemptToolResult }[] =
  [];
if (options.base) {
  const released = await projectionAt(options.base);
  projections.push({
    name: `released (${options.base})`,
    project: (result) => released(SEARCH, result),
  });
}
for (const { name, budget } of options.candidates.length ? options.candidates : DEFAULT_CANDIDATES)
  projections.push({
    name,
    project: (result) => projectKnowledgeToolResultForModel(SEARCH, result, budget ?? undefined),
  });
// The complete contract, for scale.
projections.push({ name: "complete response (no projection)", project: (result) => result });

const output: Record<string, Row[]> = {};
for (const [group, members] of groups) {
  const rows = projections.map(({ name, project }) =>
    evaluate(name, members, options.page, project),
  );
  output[group] = rows;
  console.log(`\n### ${group}, first ${options.page} results, ${members.length} queries\n`);
  console.log(
    "| Cards | Relevant returned | At least half shown | All shown | Answer shown | Chars median / p95 / max | Tokens median / p95 / max |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const row of rows)
    console.log(
      `| ${row.candidate} | ${row.returned} | ${percent(row.halfShown)} | ${percent(row.allShown)} | ${
        row.answerShown === null ? "n/a" : percent(row.answerShown)
      } | ${row.chars.median} / ${row.chars.p95} / ${row.chars.max} | ${row.tokens.median} / ${row.tokens.p95} / ${row.tokens.max} |`,
    );
}
console.error(JSON.stringify(output));
