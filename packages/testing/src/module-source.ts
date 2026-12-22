import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../..");

/**
 * The files of one module, named by its path from the repository root without
 * `.ts`: `<path>.ts` and those under `<path>/`. Files whose `register…`
 * functions the entry calls come first, in that order, so a route module reads
 * in the order it registers its routes.
 */
export function moduleFiles(path: string): { path: string; text: string }[] {
  const read = (name: string) => ({
    path: name,
    text: readFileSync(join(repo, name), "utf8"),
  });
  const entry = existsSync(join(repo, `${path}.ts`)) ? [read(`${path}.ts`)] : [];
  const files = existsSync(join(repo, path))
    ? readdirSync(join(repo, path), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .sort()
        .map((name) => read(join(path, name)))
    : [];
  const registered = entry
    .flatMap(({ text }) => [...text.matchAll(/^  .*\b(register\w+)\(/gmu)])
    .flatMap(([, name]) => files.filter(({ text }) => text.includes(`export function ${name}(`)));
  return [...entry, ...new Set([...registered, ...files])];
}

/** The source of one module as one text, in the order `moduleFiles` gives. */
export function moduleSource(path: string): string {
  return moduleFiles(path)
    .map(({ text }) => text)
    .join("\n");
}

/**
 * The functions or route registrations that the markers start, each from its
 * first line to its closing line, wherever its neighbours live.
 */
export function sourceUnit(source: string, ...markers: readonly string[]): string {
  return markers.map((marker) => oneSourceUnit(source, marker)).join("\n");
}

function oneSourceUnit(source: string, marker: string): string {
  const at = source.indexOf(marker);
  if (at === -1) throw new Error(`No source unit starts with: ${marker}`);
  let start = source.lastIndexOf("\n", at) + 1;
  // A route whose path is on its own line starts on the line above.
  if (source.slice(start, at).trim() === "" && marker.startsWith('"')) {
    start = source.lastIndexOf("\n", start - 2) + 1;
  }
  const indent = /^ */u.exec(source.slice(start, start + 80))![0];
  const close = new RegExp(`\\n${indent}[)\\]}]+[;,]?(?=\\n|$)`, "u").exec(source.slice(start));
  if (!close) throw new Error(`The source unit has no end: ${marker}`);
  return source.slice(start, start + close.index + close[0].length);
}
