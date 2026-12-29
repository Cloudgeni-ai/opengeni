import { describe, expect, test } from "bun:test";
import { beirReport, type ModeRun } from "./beir-report";

const metrics = { recallAt5: 0.5, recallAt10: 0.6, ndcgAt10: 0.4, mrrAt10: 0.3 };
const row = (mode: ModeRun["mode"], fallbacks: number): ModeRun => ({
  dataset: "fiqa",
  corpus: 57_638,
  dimensions: mode === "keyword" ? null : 1_024,
  mode,
  queries: 20,
  metrics,
  timeouts: 1,
  fallbacks,
});

function table(markdown: string): string[][] {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith("| ") && line.includes("Recall"))
    .concat(markdown.split("\n").filter((line) => /^\| 57638 \| [-0-9]+ \| [a-z]+ \|/.test(line)))
    .map((line) =>
      line
        .slice(2, -2)
        .split(" | ")
        .map((cell) => cell.trim()),
    );
}

describe("the BEIR report", () => {
  test("shows how many searches fell back to keyword, next to the timeouts", () => {
    const markdown = beirReport(
      {
        dataset: "fiqa",
        queries: 20,
        commit: "abc",
        ranAt: "2026-12-21T00:00:00Z",
        limit: 10,
        embeddingModel: "m",
        embeddings: "configured",
        spend: { ledgerTotalUsd: 0 },
      },
      [],
      [row("keyword", 0), row("vector", 0), row("hybrid", 7), row("exact", 0)],
    );
    const [header, ...rows] = table(markdown);
    const timeouts = header!.indexOf("Timeouts");
    expect(header![timeouts + 1]).toBe("Keyword fallbacks");
    // Every row has a cell under every heading.
    for (const cells of rows) expect(cells).toHaveLength(header!.length);
    const fallbacks = Object.fromEntries(rows.map((cells) => [cells[2], cells[timeouts + 1]]));
    expect(fallbacks).toEqual({ keyword: "-", vector: "0", hybrid: "7", exact: "-" });
    expect(markdown).toContain("Keyword fallbacks: searches asked for in this mode");
  });
});
