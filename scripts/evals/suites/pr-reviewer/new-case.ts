#!/usr/bin/env bun
/**
 * Starts a case file from a merged pull request, using the signed-in `gh`.
 *
 *   bun scripts/evals/suites/pr-reviewer/new-case.ts --repo owner/name --pr 123 --kind bug --id short-name
 *
 * It fills the title, description, head and merge base. For a bug case, add
 * the `bugs` entries (file and lines at the head commit) and `evidence` by
 * hand: the label is the part a person must stand behind.
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCase } from "./cases";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function gh(path: string): Record<string, unknown> {
  return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" })) as Record<
    string,
    unknown
  >;
}

const repo = flag("repo");
const pr = Number(flag("pr"));
const kind = flag("kind");
const id = flag("id");
if (!repo || !Number.isInteger(pr) || (kind !== "bug" && kind !== "clean") || !id) {
  console.error("usage: new-case.ts --repo owner/name --pr N --kind bug|clean --id short-name");
  process.exit(1);
}
const file = join(
  flag("cases-dir") ?? join(dirname(fileURLToPath(import.meta.url)), "cases"),
  `${id}.json`,
);
if (existsSync(file)) {
  console.error(`${file} already exists`);
  process.exit(1);
}

const pull = gh(`repos/${repo}/pulls/${pr}`);
const headSha = (pull.head as { sha: string }).sha;
const baseTip = (pull.base as { sha: string }).sha;
// The pull request's own change starts at the merge base, not at the base
// branch's tip, which moved on while the branch was open.
const baseSha = (
  gh(`repos/${repo}/compare/${baseTip}...${headSha}`).merge_base_commit as {
    sha: string;
  }
).sha;

const draft = {
  repository: `https://github.com/${repo}.git`,
  pullRequest: pr,
  title: String(pull.title ?? ""),
  // The repository's hygiene check refuses internal tracker ids in committed
  // files, so a line that only links one ("Fixes ABC-123.") is left out.
  description: String(pull.body ?? "")
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(?:fix(?:es)?|close[sd]?|refs?|part of)?:?\s*[A-Z]{2,6}-\d+\.?\s*$/i.test(line),
    )
    .join("\n")
    .trim(),
  baseSha,
  headSha,
  kind,
  bugs:
    kind === "bug"
      ? [{ file: "path/at/head.ts", startLine: 1, endLine: 1, summary: "What is wrong." }]
      : [],
  evidence: kind === "bug" ? "The pull request or commit that fixed it." : "",
};
parseCase(id, draft);
writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`);
console.log(`wrote ${file}${kind === "bug" ? "; now fill in bugs and evidence" : ""}`);
