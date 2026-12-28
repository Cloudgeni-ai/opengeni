/**
 * Reads a PR reviewer's final answer: the verdict heading and the Critical
 * and Bug rows of its findings table. Pure text parsing; no model.
 *
 * The reviewer's instructions fix this shape: a `###` heading with the
 * verdict and the counts above zero, then a table with one row per Critical
 * and Bug finding (category, short title, file and line).
 */
import type { Finding, FindingLocation, ParsedReview, ReviewVerdict } from "./types";

const VERDICTS: readonly [RegExp, ReviewVerdict][] = [
  [/looks good after small fixes/i, "small_fixes"],
  [/needs a decision/i, "needs_decision"],
  [/changes needed/i, "changes_needed"],
  [/review incomplete/i, "incomplete"],
  [/looks good/i, "looks_good"],
];

function verdictOf(line: string): ReviewVerdict | null {
  if (!/^#{1,6}\s/.test(line.trim())) return null;
  for (const [pattern, verdict] of VERDICTS) if (pattern.test(line)) return verdict;
  return null;
}

function countsOf(line: string): { critical: number; bug: number } | null {
  if (/no code findings/i.test(line)) return { critical: 0, bug: 0 };
  const critical = /(\d+)\s+critical/i.exec(line);
  const bug = /(\d+)\s+bugs?\b/i.exec(line);
  if (!critical && !bug) return null;
  return { critical: Number(critical?.[1] ?? 0), bug: Number(bug?.[1] ?? 0) };
}

/** A path with a file extension, then an optional line or line range. */
const LOCATION = new RegExp(
  [
    // The path: at least one extension; slashes, brackets and parentheses allowed.
    "((?:[\\w@.+\\-\\[\\]()]+/)*[\\w@.+\\-\\[\\]()]+\\.[A-Za-z][A-Za-z0-9]{0,9})",
    // `:12`, `:12-20`, `#L12`, `#L12-L20`, ` line 12`, ` lines 12-20`, ` L12`.
    "(?:(?::|#L|\\s+lines?\\s+|\\s+L)(\\d+)(?:\\s*[-–]\\s*L?(\\d+))?)?",
  ].join(""),
  "g",
);

/** Drops what a link or a diff prefix adds in front of a repository path. */
export function normalizePath(path: string): string {
  let out = path.trim().replace(/^[`'"(]+|[`'"),.;:]+$/g, "");
  const blob = /\/(?:blob|tree)\/[^/]+\/(.+)$/.exec(out);
  if (blob?.[1]) out = blob[1];
  out = out.replace(/^(?:\.\/|[ab]\/)/, "");
  return out;
}

export function locationsIn(text: string): FindingLocation[] {
  const found: FindingLocation[] = [];
  // A link's target carries the full path and `#L` anchor: read both its text and its target.
  const plain = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 $2").replace(/[`*]/g, "");
  for (const match of plain.matchAll(LOCATION)) {
    const file = normalizePath(match[1] ?? "");
    const start = match[2] ? Number(match[2]) : null;
    const end = match[3] ? Number(match[3]) : start;
    // Prose has dotted words too ("e.g", "Node.js", "v2.0"): a file reference
    // names a directory or a line.
    if (!file || (!file.includes("/") && start === null)) continue;
    if (/^v?\d+(?:\.\d+)+$/.test(file)) continue;
    if (found.some((item) => item.file === file && item.startLine === start)) continue;
    found.push({ file, startLine: start, endLine: end });
  }
  return found;
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

function categoryOf(cell: string): Finding["category"] | null {
  const word = /^[^A-Za-z]*([A-Za-z]+)/.exec(cell.replace(/[*_`]/g, ""))?.[1]?.toLowerCase();
  return word === "critical" || word === "bug" ? word : null;
}

function plainText(cell: string): string {
  return cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .trim();
}

/**
 * Parses the last review in the answer. A chat can hold an earlier progress
 * message; the review that counts is the one under the last verdict heading.
 */
export function parseReview(answer: string): ParsedReview {
  const lines = answer.split(/\r?\n/);
  let verdictLine = -1;
  let verdict: ReviewVerdict | null = null;
  for (const [index, line] of lines.entries()) {
    const found = verdictOf(line);
    if (found) {
      verdict = found;
      verdictLine = index;
    }
  }
  const headingCounts = verdictLine >= 0 ? countsOf(lines[verdictLine] ?? "") : null;
  const findings: Finding[] = [];
  for (const line of lines.slice(Math.max(0, verdictLine))) {
    if (!line.trim().startsWith("|")) continue;
    const row = cells(line);
    // The separator row (`|---|---|`) and the header row carry no category.
    const categoryIndex = row.findIndex((cell) => categoryOf(cell) !== null);
    if (categoryIndex < 0) continue;
    const category = categoryOf(row[categoryIndex] ?? "");
    if (!category) continue;
    const others = row.filter((_, index) => index !== categoryIndex);
    const locations = locationsIn(others.join(" | "));
    // The title is the cell that is not the location: the longest one without a path.
    const title =
      others
        .map(plainText)
        .filter((cell) => locationsIn(cell).length === 0)
        .sort((a, b) => b.length - a.length)[0] ?? plainText(others[0] ?? "");
    findings.push({ category, title, locations });
  }
  return { verdict, headingCounts, findings };
}
