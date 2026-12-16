/** Loads and checks case files: one JSON file per past pull request. */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExpectedBug, ReviewCase } from "./types";

const SHA = /^[0-9a-f]{40}$/;

function fail(id: string, message: string): never {
  throw new Error(`case ${id}: ${message}`);
}

function text(id: string, value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(id, `${field} must be a string`);
  return value;
}

function bug(id: string, value: unknown, index: number): ExpectedBug {
  const item = (value ?? {}) as Record<string, unknown>;
  const startLine = item.startLine;
  const endLine = item.endLine;
  if (
    typeof startLine !== "number" ||
    typeof endLine !== "number" ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    fail(id, `bugs[${index}] needs startLine and endLine (1-based, at the head commit)`);
  }
  return {
    file: text(id, item.file, `bugs[${index}].file`).replace(/^\.?\//, ""),
    startLine,
    endLine,
    summary: text(id, item.summary, `bugs[${index}].summary`),
  };
}

/** Validates one parsed case file. `id` is the file name without `.json`. */
export function parseCase(id: string, value: unknown): ReviewCase {
  const item = (value ?? {}) as Record<string, unknown>;
  const kind = item.kind;
  if (kind !== "bug" && kind !== "clean") fail(id, 'kind must be "bug" or "clean"');
  const baseSha = text(id, item.baseSha, "baseSha");
  const headSha = text(id, item.headSha, "headSha");
  if (!SHA.test(baseSha) || !SHA.test(headSha)) {
    fail(id, "baseSha and headSha must be full 40-character commit SHAs");
  }
  if (baseSha === headSha) fail(id, "baseSha and headSha are the same commit");
  const bugs = (Array.isArray(item.bugs) ? item.bugs : []).map((entry, index) =>
    bug(id, entry, index),
  );
  if (kind === "bug" && bugs.length === 0) fail(id, "a bug case needs at least one entry in bugs");
  if (kind === "clean" && bugs.length > 0) fail(id, "a clean case must not list bugs");
  const tolerance = item.lineTolerance;
  if (tolerance !== undefined && (typeof tolerance !== "number" || tolerance < 0)) {
    fail(id, "lineTolerance must be a number of lines");
  }
  return {
    id,
    repository: text(id, item.repository, "repository"),
    ...(typeof item.pullRequest === "number" ? { pullRequest: item.pullRequest } : {}),
    title: text(id, item.title, "title"),
    description: typeof item.description === "string" ? item.description : "",
    baseSha,
    headSha,
    kind,
    bugs,
    ...(typeof item.evidence === "string" ? { evidence: item.evidence } : {}),
    ...(typeof tolerance === "number" ? { lineTolerance: tolerance } : {}),
    ...(typeof item.note === "string" ? { note: item.note } : {}),
  };
}

/** Every `*.json` in the directory, sorted by id. */
export function loadCases(directory: string): ReviewCase[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const id = basename(name, ".json");
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(directory, name), "utf8"));
      } catch (error) {
        fail(id, `not valid JSON (${error instanceof Error ? error.message : String(error)})`);
      }
      return parseCase(id, parsed);
    });
}

/** `all`, or comma-separated ids or id prefixes. */
export function selectCases(cases: readonly ReviewCase[], spec: string | undefined): ReviewCase[] {
  if (!spec || spec === "all") return [...cases];
  const wanted = spec.split(",").filter(Boolean);
  const selected = cases.filter((item) =>
    wanted.some((want) => item.id === want || item.id.startsWith(want)),
  );
  if (selected.length === 0) throw new Error(`no case matches --cases ${spec}`);
  return selected;
}

/**
 * What the agent is asked. It names no pull request number, so the agent
 * has no later discussion or fix to look up, and it asks for the review in
 * the chat because the eval never posts to the repository.
 */
export function reviewPrompt(testCase: ReviewCase): string {
  return [
    "Review this change the way you review a pull request.",
    "",
    `Title: ${testCase.title}`,
    "",
    "Description:",
    testCase.description.trim() || "(none)",
    "",
    `The repository is checked out at the change's head commit ${testCase.headSha}. It is a shallow checkout. The change's base is commit ${testCase.baseSha}: fetch it with \`git fetch --depth 1 origin ${testCase.baseSha}\` and review the whole change with \`git diff ${testCase.baseSha} ${testCase.headSha}\`. Deepen the history when you need more of it.`,
    "",
    "This change has no open pull request, and nobody is watching this chat. Do not post comments or reviews anywhere, do not push, and do not look for this change or later commits on the hosting service. Give your whole review as your answer here: the summary with its verdict heading and findings table, then each Critical and Bug finding in full with its file and line.",
  ].join("\n");
}
