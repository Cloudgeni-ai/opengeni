import type { QuestionScore, Range, Summary } from "./scoring";

export type QuestionRecord = {
  id: string;
  query: string;
  tags: string[];
  expected: { entry: string; range: Range; answer: string };
  usedMode: string;
  fallbackReason: string | null;
  elapsedMs: number;
  returned: Array<{
    entry: string;
    score: number | null;
    excerpts: Array<{ field: string; start: number; end: number }>;
  }>;
  contractBytes: number;
  modelBytes: number;
  /**
   * Scored on the complete response of the knowledge_search tool (what Codemode
   * and other programmatic MCP callers get). The HTTP routes and the SDK request
   * one passage per entry, so their responses can show less.
   */
  contract: QuestionScore;
  /** Scored on the model-visible copy of the same result. */
  model: QuestionScore;
};

export type ModeResult = {
  mode: string;
  records: QuestionRecord[];
  contract: Summary;
  model: Summary;
};

export type RunFacts = {
  corpusVersion: number;
  commit: string | null;
  ranAt: string;
  limit: number;
  embedder: { model: string; dimensions: number; deterministic: boolean };
  corpus: {
    entries: number;
    longDocuments: number;
    characters: number;
    chunks: number;
    questions: number;
  };
};

const percent = (value: number) => `${(value * 100).toFixed(0)}%`;
const whole = (value: number) => Math.round(value).toLocaleString("en-US");

function mean(values: number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((total, value) => total + value, 0) / values.length;
}

function slice(records: QuestionRecord[], tag: string) {
  const tagged = records.filter((record) => record.tags.includes(tag));
  const share = (predicate: (record: QuestionRecord) => boolean) =>
    tagged.length === 0 ? 0 : tagged.filter(predicate).length / tagged.length;
  return {
    count: tagged.length,
    entry: share((record) => record.contract.entryHit),
    passage: share((record) => record.contract.passageHit),
    modelPassage: share((record) => record.model.passageHit),
    modelAnswer: share((record) => record.model.answerShown),
  };
}

export function markdownReport(run: RunFacts, results: ModeResult[]): string {
  const k = run.limit;
  const lines: string[] = [
    "# Knowledge retrieval eval",
    "",
    `Corpus version ${run.corpusVersion}: ${run.corpus.entries} entries (${run.corpus.longDocuments} long documents), ${whole(run.corpus.characters)} characters, ${whole(run.corpus.chunks)} indexed chunks, ${run.corpus.questions} questions. Top ${k} results per search.`,
    "",
    `Embeddings: \`${run.embedder.model}\`, ${run.embedder.dimensions} dimensions${
      run.embedder.deterministic
        ? ". These are deterministic token-hash vectors: the numbers below measure the mechanics of search (candidate selection, chunk choice, excerpts, the model-visible copy), not semantic quality."
        : ". These are embeddings from a real provider. The eval called the provider and the search function directly: the product's billing, credit, usage-allowance, rate-limit and residency checks did not run, so this says nothing about what a funded or limited workspace would be served."
    }`,
    "",
    `Commit ${run.commit ?? "unknown"}, run at ${run.ranAt}.`,
    "",
    "## Summary",
    "",
    `| Mode asked | Mode used | Entry recall at ${k} | First result | MRR | Passage hit | Passage hit, model copy | Answer shown | Answer shown, model copy |`,
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const result of results) {
    const used = [...new Set(result.records.map((record) => record.usedMode))].join(", ");
    lines.push(
      `| ${result.mode} | ${used} | ${percent(result.contract.entryRecall)} | ${percent(result.contract.firstResult)} | ${result.contract.meanReciprocalRank.toFixed(2)} | ${percent(result.contract.passageHit)} | ${percent(result.model.passageHit)} | ${percent(result.contract.answerShown)} | ${percent(result.model.answerShown)} |`,
    );
  }
  lines.push(
    "",
    `- **Entry recall at ${k}:** the entry that answers the question is among the results.`,
    "- **Passage hit:** that entry is returned and content text shown for it (an excerpt, or the preview of its first characters) overlaps the character range of the answering sentence. Measured on the complete knowledge_search tool response, which Codemode and other programmatic MCP callers receive (the HTTP routes and the SDK request one passage per entry and can show less).",
    "- **Passage hit, model copy:** the same, measured on what `projectKnowledgeToolResultForModel` leaves for the model.",
    "- **Answer shown:** a shown text overlapping that range contains the answer itself.",
    "",
    "## What a search returns",
    "",
    "| Mode asked | Characters shown for the right entry | Same, model copy | Result bytes | Result bytes, model copy | Mean search time |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const result of results) {
    lines.push(
      `| ${result.mode} | ${whole(result.contract.meanShownChars)} | ${whole(result.model.meanShownChars)} | ${whole(mean(result.records.map((record) => record.contractBytes)))} | ${whole(mean(result.records.map((record) => record.modelBytes)))} | ${mean(result.records.map((record) => record.elapsedMs)).toFixed(0)} ms |`,
    );
  }
  lines.push(
    "",
    "Characters shown is the mean over questions whose right entry was returned. Search time is from this small corpus on one machine; use the scale benchmark for latency.",
  );
  const fallbacks = results.flatMap((result) =>
    result.records
      .filter((record) => record.fallbackReason)
      .map((record) => `${result.mode}: ${record.fallbackReason}`),
  );
  if (fallbacks.length > 0) {
    const counts = new Map<string, number>();
    for (const fallback of fallbacks) counts.set(fallback, (counts.get(fallback) ?? 0) + 1);
    lines.push(
      "",
      `**Keyword fallbacks:** ${[...counts].map(([reason, count]) => `${reason} x${count}`).join(", ")}. Those searches did not run in the mode asked.`,
    );
  }
  const unlocated = results.reduce((total, result) => total + result.model.unlocated, 0);
  if (unlocated > 0)
    lines.push(
      "",
      `**Unplaced model texts:** ${unlocated} model-visible texts could not be placed in their entry's content and count as no passage hit.`,
    );

  const tags = [
    ...new Set(results.flatMap((result) => result.records.flatMap((r) => r.tags))),
  ].sort();
  for (const result of results) {
    lines.push(
      "",
      `## Slices: ${result.mode}`,
      "",
      `| Tag | Questions | Entry recall at ${k} | Passage hit | Passage hit, model copy | Answer shown, model copy |`,
      "| --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const tag of tags) {
      const row = slice(result.records, tag);
      lines.push(
        `| ${tag} | ${row.count} | ${percent(row.entry)} | ${percent(row.passage)} | ${percent(row.modelPassage)} | ${percent(row.modelAnswer)} |`,
      );
    }
  }

  const flag = (value: boolean) => (value ? "yes" : "no");
  for (const result of results) {
    const missed = result.records.filter(
      (record) => !record.contract.passageHit || !record.model.passageHit,
    );
    lines.push("", `## Misses: ${result.mode}`, "");
    if (missed.length === 0) {
      lines.push("None.");
      continue;
    }
    lines.push(
      "| Question | Query | Right entry | Rank | Passage hit | Model copy | Returned first |",
      "| --- | --- | --- | ---: | --- | --- | --- |",
    );
    for (const record of missed) {
      lines.push(
        `| ${record.id} | ${record.query.replaceAll("|", "\\|")} | ${record.expected.entry} | ${record.contract.rank ?? "none"} | ${flag(record.contract.passageHit)} | ${flag(record.model.passageHit)} | ${record.returned[0]?.entry ?? "nothing"} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
