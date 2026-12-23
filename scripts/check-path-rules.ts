#!/usr/bin/env bun
/**
 * Rules that pick work by source path: workflow filters, impact and PR plans,
 * guards, code owners, Dockerfile copies. They fail silently: when `x.ts`
 * becomes a small entry beside a folder `x/`, a rule naming only `x.ts` stops
 * matching the code, and nothing turns red.
 *
 * Every source path a rule file names must exist, and one with a folder of
 * the same name beside it must have that folder named in the same file too
 * (`x/`, `x/**`, or `x(/.*)?\.ts` in a regular expression).
 *
 *   bun scripts/check-path-rules.ts
 */
import { readFileSync } from "node:fs";

import { trackedRepositoryFiles, withoutComments } from "./ci/test-dependency-graph";

/** Files whose source paths select what runs, is checked, owned or copied. */
const RULE_FILES = [
  /^\.github\/(?:CODEOWNERS|workflows\/[^/]+\.yml|actions\/.+)$/,
  /^\.(?:changeset\/config\.json|dockerignore|gitleaks\.toml|oxfmtrc\.json|oxlintrc\.json)$/,
  /^(?:package\.json|bunfig\.toml)$/,
  /^docker\/[^/]*(?:\.Dockerfile|\.sh)$/,
  /^scripts\/(?:ci|batcher)\/[^/]+\.(?:ts|sh|jq)$/,
  /^scripts\/(?:check-[^/]+|migration-[^/]+|web-bundle-budget|build-[^/]+)\.ts$/,
  /^scripts\/fixtures\/.+\.cjs$/,
];

/** Rules that mean the entry module alone, each with its reason. */
export const ENTRY_ONLY: Readonly<Record<string, string>> = {
  "packages/react/src/app/routes/sessions-index.tsx":
    "the web bundle manifest is keyed by the lazily loaded route module",
  "packages/react/src/timeline/projection.ts":
    "the Metro fixture edits one import of the entry module",
  "packages/db/src/schema.ts":
    "the code structure guard follows the entry's re-exports into the folder",
};

/** A path inside a workspace; what a command runs from scripts/ or test/ fails loudly by itself. */
const SOURCE_PATH =
  /(?<![\w-]\/|[\w-])((?:agent|apps|compute|examples|packages)\/[\w@./()|*?+-]+)/g;
const SOURCE_FILE =
  /^([\w@./*?+-]+\/(?:src|test|scripts)\/[\w@./*?+-]+\.(?:tsx?|mjs|cjs|rs|css))(?![\w-])/;

export type PathRuleFinding = { rule: string; path: string; problem: string };

/** `a/(b|c)(/.*)?.ts` as every path it can stand for. */
function alternatives(pattern: string): string[] {
  const group = /\(([^()]*)\)(\?)?/.exec(pattern);
  if (!group) return pattern.split("|");
  const options = group[1]!.replace(/^\?:/, "").split("|");
  if (group[2]) options.push("");
  const before = pattern.slice(0, group.index);
  const after = pattern.slice(group.index + group[0].length);
  return options.flatMap((option) => alternatives(`${before}${option}${after}`));
}

/** The paths a rule file names, with regular expression escapes and shell roots removed. */
export function namedPaths(rule: string, text: string): string[] {
  const source = /\.[cm]?[jt]s$/.test(rule)
    ? withoutComments(text)
    : text.replace(/^\s*#.*$/gm, "");
  const plain = source.replace(/\\+([./])/g, "$1").replace(/\$\w+\//g, "");
  return [...plain.matchAll(SOURCE_PATH)].flatMap((match) => alternatives(match[1]!));
}

export function pathRuleFindings(
  files: readonly string[],
  read: (path: string) => string,
): PathRuleFinding[] {
  const tracked = new Set(files);
  const folders = new Set<string>();
  for (const file of files) {
    for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) {
      folders.add(file.slice(0, at));
    }
  }
  const findings: PathRuleFinding[] = [];
  for (const rule of files) {
    if (/\.test\.ts$/.test(rule) || !RULE_FILES.some((pattern) => pattern.test(rule))) continue;
    const named = namedPaths(rule, read(rule));
    const sources = new Set(named.flatMap((path) => SOURCE_FILE.exec(path)?.[1] ?? []));
    for (const path of sources) {
      if (/[*?+]/.test(path)) continue;
      const folder = path.replace(/\.\w+$/, "");
      // `x(/.*)?.ts` still covers the module when `x.ts` itself moved into `x/`.
      if (folders.has(folder) && named.some((other) => other.startsWith(`${folder}/`))) continue;
      if (!tracked.has(path)) {
        findings.push({ rule, path, problem: "no longer exists" });
      } else if (folders.has(folder) && !(path in ENTRY_ONLY)) {
        findings.push({ rule, path, problem: `is the entry of ${folder}/, which no rule names` });
      }
    }
  }
  return findings;
}

if (import.meta.main) {
  const findings = pathRuleFindings(trackedRepositoryFiles(), (path) => readFileSync(path, "utf8"));
  for (const { rule, path, problem } of findings) {
    console.error(`::error file=${rule}::${path} ${problem}.`);
  }
  if (findings.length > 0) {
    console.error(
      "A rule must select the same work for every file of a module. Name the folder as well, or add the path to ENTRY_ONLY in scripts/check-path-rules.ts with its reason.",
    );
    process.exit(1);
  }
  console.log("Every source path the repository's rules name exists and covers its folder.");
}
