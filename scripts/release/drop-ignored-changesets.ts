#!/usr/bin/env bun
/**
 * Drops changesets that name only ignored packages.
 *
 * `changeset version` never consumes a changeset whose packages are all in
 * `.changeset/config.json` `ignore` (for example `opengeni-web`), so such a
 * file would stay in the Version PR tree forever. The release candidate
 * refuses any pending changeset, so one leftover note blocks every release.
 * Ignored packages are not versioned by Changesets, so nothing else reads these
 * notes and they are removed together with the consumed ones.
 *
 * Notes that name `@opengeni/deployment` are for people who run the Helm chart,
 * so their text is first added to the chart's own changelog. The changelog is
 * replaced in one step before anything is deleted: a failure leaves every note
 * in place, and a second run adds nothing twice.
 *
 * Usage (part of `bun run changeset:version`, after `changeset version`):
 *   bun scripts/release/drop-ignored-changesets.ts
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../publishable-workspaces";

/** Package names in a changeset's front matter, or undefined if it has none. */
export function changesetPackages(source: string): string[] | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n?---/.exec(source);
  if (!match) return undefined;
  const packages: string[] = [];
  for (const line of match[1]!.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const entry = /^(["']?)([^"':]+)\1\s*:\s*(major|minor|patch|none)\s*$/.exec(trimmed);
    if (!entry) throw new Error(`unrecognized changeset front matter line: ${line}`);
    packages.push(entry[2]!);
  }
  return packages;
}

export function ignoredOnlyChangesets(directory: string, ignored: readonly string[]): string[] {
  const ignoredSet = new Set(ignored);
  return readdirSync(directory)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .filter((name) => {
      const packages = changesetPackages(readFileSync(join(directory, name), "utf8"));
      return (
        packages !== undefined &&
        packages.length > 0 &&
        packages.every((pkg) => ignoredSet.has(pkg))
      );
    })
    .sort();
}

const CHART_PACKAGE = "@opengeni/deployment";
const CHART_CHANGELOG = "deploy/helm/opengeni/CHANGELOG.md";
const CHART_CHANGELOG_HEADER = `# Opengeni Helm chart changes

Changes to the chart that a self-hosted installation may notice, newest first.
Release tooling writes this file from the changesets that name
\`${CHART_PACKAGE}\`; do not edit it by hand.
`;
const ENTRY_START = /^<!-- changeset: /m;

/** One changelog entry. Its marker names the note and its text, so the same note is added once. */
function chartEntry(name: string, source: string): { marker: string; text: string } | undefined {
  const body = source
    .replace(/^---\r?\n[\s\S]*?\r?\n?---/, "")
    .split(/\r?\n/)
    // Git's whitespace check refuses a tab after the item's indentation.
    .map((line) => line.trimEnd().replace(/^\s+/, (indent) => indent.replaceAll("\t", "  ")))
    .join("\n")
    .trim();
  if (body === "") return undefined;
  const digest = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const marker = `<!-- changeset: ${name} ${digest} -->`;
  const item = body
    .split("\n")
    .map((line, index) => (index === 0 ? `- ${line}` : line === "" ? "" : `  ${line}`))
    .join("\n");
  return { marker, text: `${marker}\n\n${item}\n` };
}

/** The chart changelog with every not yet recorded chart note added on top. */
export function chartChangelogWithNotes(
  current: string | undefined,
  notes: readonly { name: string; source: string }[],
): string | undefined {
  const added = notes
    .map(({ name, source }) => chartEntry(name, source))
    .filter((entry) => entry !== undefined)
    .filter((entry) => !current?.includes(entry.marker))
    .map((entry) => entry.text);
  if (added.length === 0) return current;
  const changelog = current ?? CHART_CHANGELOG_HEADER;
  const first = changelog.search(ENTRY_START);
  const header = (first === -1 ? changelog : changelog.slice(0, first)).trimEnd();
  const earlier = first === -1 ? [] : [changelog.slice(first)];
  return [`${header}\n`, ...added, ...earlier].join("\n");
}

/** Records chart notes in the chart changelog, then removes ignored-only changesets. */
export function dropIgnoredChangesets(root: string): string[] {
  const directory = join(root, ".changeset");
  const config = JSON.parse(readFileSync(join(directory, "config.json"), "utf8")) as {
    ignore?: string[];
  };
  const dropped = ignoredOnlyChangesets(directory, config.ignore ?? []);
  const chartNotes = readdirSync(directory)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .sort()
    .map((name) => ({ name, source: readFileSync(join(directory, name), "utf8") }))
    .filter(({ source }) => changesetPackages(source)?.includes(CHART_PACKAGE));

  const path = join(root, CHART_CHANGELOG);
  const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const next = chartChangelogWithNotes(current, chartNotes);
  if (next !== undefined && next !== current) {
    const pending = `${path}.tmp`;
    try {
      writeFileSync(pending, next);
      renameSync(pending, path);
    } catch (error) {
      rmSync(pending, { force: true });
      throw error;
    }
  }
  for (const name of dropped) rmSync(join(directory, name));
  return dropped;
}

if (import.meta.main) {
  for (const name of dropIgnoredChangesets(repoRoot)) {
    console.log(`dropped ignored-package changeset .changeset/${name}`);
  }
}
