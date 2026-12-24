#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

/**
 * Keeps the source tree easy to find your way in. Four things may only get
 * better, never worse, than `code-structure-baseline.json` records:
 *
 * - files over 2,000 lines, each with the length it may not pass
 * - modules that take part in an import cycle (type-only imports don't count)
 * - functions that exist word for word in more than one file
 * - exported values nothing else in the repository mentions
 *
 * An entry that is no longer needed fails too, so the baseline shrinks with
 * the code. `--update` removes such entries and never adds or raises one.
 * docs/code-structure.md says what to do about each finding.
 */
export const MAX_LINES = 2_000;

export type Baseline = {
  /** File to the number of lines it may have. */
  longFiles: Record<string, number>;
  /** Modules that import themselves through other modules. */
  cyclicModules: string[];
  /** Function name to the files that each hold a copy. */
  duplicateFunctions: Record<string, string[]>;
  /** "file: name" of exports nothing else mentions. */
  unusedExports: string[];
};

export type SourceTree = {
  /** Hand-written TypeScript that is not a test, by path. */
  sources: ReadonlyMap<string, string>;
  /** The same for Rust and JavaScript, which only the size rule reads. */
  otherSources: ReadonlyMap<string, string>;
  /** Every other text file that may mention an exported name. */
  others: readonly string[];
  /** Names with readers outside the repository, by package directory. */
  published: ReadonlyMap<string, ReadonlySet<string>>;
};

const sourcePattern =
  /^(?:agent|apps|compute|examples|packages|scripts|sites)\/.*\.(?:ts|tsx|mts|js|mjs|cjs|rs)$/;
const notHandWrittenSource =
  /(?:^|\/)(?:tests?|e2e|fixtures?|__tests__|gen|generated|vendor|dist|node_modules)\/|\.(?:test|spec|stories|e2e|gen|generated)\.[a-z]+$|\.d\.m?ts$|(?:^|\/)(?:test-[^/]*|tests\.rs)$/;
const typeScript = /\.(?:ts|tsx|mts)$/;
const mentionPattern = /\.(?:ts|tsx|mts|mjs|cjs|js|rs|json|html|sh|ya?ml|toml)$/;

export function isHandWrittenSource(path: string): boolean {
  return sourcePattern.test(path) && !notHandWrittenSource.test(path);
}

export function longFiles(sources: SourceTree["sources"]): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [path, text] of sources) {
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    if (lines > MAX_LINES) found[path] = lines;
  }
  return found;
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

function resolveSource(from: string, specifier: string, sources: SourceTree["sources"]) {
  // "@/" is the web and mobile apps' alias for their own src folder.
  const target = (
    specifier.startsWith("@/")
      ? join(from.split("/").slice(0, 2).join("/"), "src", specifier.slice(2))
      : normalize(join(dirname(from), specifier))
  ).replace(/\.js$/, "");
  return [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`].find((path) =>
    sources.has(path),
  );
}

/** The modules a file loads when it is evaluated. Dynamic and type-only imports load nothing. */
function evaluatedImports(path: string, text: string, sources: SourceTree["sources"]): string[] {
  const transpiler = path.endsWith("x") ? transpilers.tsx : transpilers.ts;
  return transpiler
    .scanImports(text.replace(/^#!.*/, ""))
    .filter((entry) => entry.kind === "import-statement" && /^(?:\.|@\/)/.test(entry.path))
    .flatMap((entry) => {
      const target = resolveSource(path, entry.path, sources);
      return target && target !== path ? [target] : [];
    });
}

/** Modules in a strongly connected component of more than one module (Tarjan, iterative). */
export function cyclicModules(sources: SourceTree["sources"]): string[] {
  const imports = new Map(
    [...sources].map(([path, text]) => [path, evaluatedImports(path, text, sources)]),
  );
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[] = [];
  const open = (path: string) => {
    order.set(path, order.size);
    low.set(path, order.get(path)!);
    stack.push(path);
    onStack.add(path);
    return { path, next: 0 };
  };
  for (const root of imports.keys()) {
    if (order.has(root)) continue;
    const work = [open(root)];
    while (work.length > 0) {
      const frame = work.at(-1)!;
      const target = imports.get(frame.path)![frame.next++];
      if (target !== undefined) {
        if (!order.has(target)) work.push(open(target));
        else if (onStack.has(target))
          low.set(frame.path, Math.min(low.get(frame.path)!, order.get(target)!));
        continue;
      }
      work.pop();
      const parent = work.at(-1);
      if (parent) low.set(parent.path, Math.min(low.get(parent.path)!, low.get(frame.path)!));
      if (low.get(frame.path) !== order.get(frame.path)) continue;
      const component = stack.splice(stack.indexOf(frame.path));
      for (const path of component) onStack.delete(path);
      if (component.length > 1) found.push(...component);
    }
  }
  return found.sort();
}

/** Too short to be worth a shared home: a one-line guard or a constant getter. */
const MIN_DUPLICATE_CHARACTERS = 60;

/**
 * Top-level functions with the same name and body in several files. The
 * formatter puts a top-level function's closing brace at the start of a line,
 * so its text ends there.
 */
export function duplicateFunctions(sources: SourceTree["sources"]): Record<string, string[]> {
  const byText = new Map<string, { name: string; files: Set<string> }>();
  const pattern = /^(?:export )?((?:async )?function\*? ([A-Za-z_$][\w$]*)[\s\S]*?\n\})$/gm;
  for (const [path, text] of sources) {
    for (const match of text.matchAll(pattern)) {
      const body = match[1]!
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\s+/g, "");
      if (body.length < MIN_DUPLICATE_CHARACTERS) continue;
      const entry = byText.get(body) ?? { name: match[2]!, files: new Set() };
      entry.files.add(path);
      byText.set(body, entry);
    }
  }
  const found: Record<string, Set<string>> = {};
  for (const { name, files } of byText.values())
    if (files.size > 1) for (const file of files) (found[name] ??= new Set()).add(file);
  return Object.fromEntries(
    Object.entries(found)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, files]) => [name, [...files].sort()]),
  );
}

const exportDeclaration =
  /^export (?:declare )?(?:abstract )?(?:async )?(?:const|let|function\*?|class|type|interface|enum) ([A-Za-z_$][\w$]*)/gm;

/** The same for what exists at run time. A type is exported with the function that takes it. */
const valueDeclaration =
  /^export (?:abstract )?(?:async )?(?:const|let|function\*?|class|enum) ([A-Za-z_$][\w$]*)/gm;

/** Names an `export { … } from` list passes on. Passing a name on doesn't use it. */
const reexportList = /^export (?:type )?\{([^}]*)\} from "[^"]+";$/gm;

/**
 * Exported values whose name occurs in no other file, tests and scripts
 * included. While such a value is exported, lint can't tell that it is dead. A
 * name that several files export counts as used, since the text doesn't say
 * which one is meant.
 */
export function unusedExports({ sources, otherSources, others, published }: SourceTree): string[] {
  const exported = new Map<string, string[]>();
  for (const [path, text] of sources) {
    // Examples are read by people, and Expo Router reads a route's exports by name.
    if (/^(?:examples|apps\/mobile\/app)\//.test(path)) continue;
    for (const [, name] of text.matchAll(valueDeclaration))
      exported.set(name!, [...(exported.get(name!) ?? []), path]);
  }
  const mentions = new Map<string, number>();
  for (const text of [...sources.values(), ...otherSources.values(), ...others]) {
    const uses = text.replace(reexportList, (_, names: string) =>
      [...names.matchAll(/(\S+) as \S+/g)].map((match) => match[1]).join(" "),
    );
    for (const word of new Set(uses.match(/[A-Za-z_$][\w$]*/g)))
      if (exported.has(word)) mentions.set(word, (mentions.get(word) ?? 0) + 1);
  }
  return [...exported]
    .filter(([name, files]) => files.length === 1 && mentions.get(name) === 1)
    .filter(([name, files]) => !published.get(packageOf(files[0]!))?.has(name))
    .map(([name, files]) => `${files[0]}: ${name}`)
    .sort();
}

export function measure(tree: SourceTree): Baseline {
  return {
    longFiles: longFiles(new Map([...tree.sources, ...tree.otherSources])),
    cyclicModules: cyclicModules(tree.sources),
    duplicateFunctions: duplicateFunctions(tree.sources),
    unusedExports: unusedExports(tree),
  };
}

const FIX = {
  longFile:
    "split it by responsibility into modules in a folder named after it (docs/code-structure.md)",
  cycle: "move what both need into a third module",
  duplicate: "keep one copy in the package that owns the concept and import it",
  unused: "delete it, or drop `export` if its own file uses it",
};

/** What got worse than the baseline allows, and what the baseline still lists for nothing. */
export function compare(now: Baseline, allowed: Baseline): { worse: string[]; stale: string[] } {
  const worse: string[] = [];
  const stale: string[] = [];
  for (const [path, lines] of Object.entries(now.longFiles)) {
    const limit = allowed.longFiles[path] ?? MAX_LINES;
    if (lines > limit) worse.push(`${path} has ${lines} lines, ${limit} allowed: ${FIX.longFile}`);
  }
  for (const path of Object.keys(allowed.longFiles))
    if (!(path in now.longFiles)) stale.push(`longFiles: ${path}`);

  const list = (key: "cyclicModules" | "unusedExports", problem: string, fix: string) => {
    for (const entry of now[key])
      if (!allowed[key].includes(entry)) worse.push(`${entry} ${problem}: ${fix}`);
    for (const entry of allowed[key]) if (!now[key].includes(entry)) stale.push(`${key}: ${entry}`);
  };
  list("cyclicModules", "imports itself through other modules", FIX.cycle);
  list("unusedExports", "is exported, but nothing else mentions it", FIX.unused);

  for (const [name, files] of Object.entries(now.duplicateFunctions)) {
    const known = allowed.duplicateFunctions[name] ?? [];
    for (const path of files)
      if (!known.includes(path)) {
        const others = files.filter((other) => other !== path).join(", ");
        worse.push(`${path} repeats ${name}() from ${others}: ${FIX.duplicate}`);
      }
  }
  for (const [name, files] of Object.entries(allowed.duplicateFunctions))
    for (const path of files)
      if (!now.duplicateFunctions[name]?.includes(path))
        stale.push(`duplicateFunctions: ${name} in ${path}`);
  return { worse, stale };
}

/** The baseline without its stale entries. It never gains an entry or a higher limit. */
export function shrink(now: Baseline, allowed: Baseline): Baseline {
  return {
    longFiles: Object.fromEntries(
      Object.entries(allowed.longFiles)
        .filter(([path]) => path in now.longFiles)
        .map(([path, limit]) => [path, Math.min(limit, now.longFiles[path]!)]),
    ),
    cyclicModules: allowed.cyclicModules.filter((path) => now.cyclicModules.includes(path)),
    duplicateFunctions: Object.fromEntries(
      Object.entries(allowed.duplicateFunctions)
        .map(([name, files]): [string, string[]] => [
          name,
          files.filter((file) => now.duplicateFunctions[name]?.includes(file)),
        ])
        .filter(([, files]) => files.length > 0),
    ),
    unusedExports: allowed.unusedExports.filter((entry) => now.unusedExports.includes(entry)),
  };
}

const BASELINE = "scripts/code-structure-baseline.json";

/** Packages other repositories import, and the database schema that Drizzle reads as a whole. */
const PUBLISHED_PACKAGES = [
  "apps/api",
  "apps/worker",
  "packages/agent-host",
  "packages/codemode",
  "packages/connect",
  "packages/ogtool",
  "packages/react",
  "packages/react-native",
  "packages/sdk",
];
const READ_AS_A_WHOLE = ["packages/db/src/schema.ts"];

const packageOf = (path: string) => path.split("/").slice(0, 2).join("/");

/** Every name a module exports, following `export *` within the repository's sources. */
function exportedNames(path: string, sources: SourceTree["sources"]): string[] {
  const text = sources.get(path) ?? "";
  return [
    ...[...text.matchAll(exportDeclaration)].map((match) => match[1]!),
    ...[...text.matchAll(/^export (?:type )?\{([^}]*)\}/gm)].flatMap((match) =>
      match[1]!.split(",").map((name) => name.trim().split(/\s+/).at(-1)!),
    ),
    ...[...text.matchAll(/^export \* from "(\.[^"]*)";$/gm)].flatMap((match) => {
      const target = resolveSource(path, match[1]!, sources);
      return target ? exportedNames(target, sources) : [];
    }),
  ];
}

function publishedExports(root: string, sources: SourceTree["sources"]): SourceTree["published"] {
  const names = new Map<string, Set<string>>();
  const add = (path: string) => {
    const known = names.get(packageOf(path)) ?? new Set();
    for (const name of exportedNames(path, sources)) known.add(name);
    names.set(packageOf(path), known);
  };
  for (const directory of PUBLISHED_PACKAGES) {
    const { exports } = JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8")) as {
      exports: Record<string, string | { types?: string; default?: string }>;
    };
    for (const entry of Object.values(exports)) {
      const target = typeof entry === "string" ? entry : (entry.default ?? entry.types ?? "");
      if (!target.includes("*")) add(join(directory, target));
    }
  }
  for (const path of READ_AS_A_WHOLE) add(path);
  return names;
}

export function readTree(root: string): SourceTree {
  const listed = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files: ${listed.stderr}`);
  // A name in the baseline itself is not a use of it.
  const paths = [...new Set(listed.stdout.split("\0"))].filter(
    (path) => mentionPattern.test(path) && path !== BASELINE && existsSync(join(root, path)),
  );
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const handWritten = paths.filter(isHandWrittenSource);
  const readAll = (names: string[]) => new Map(names.map((path) => [path, read(path)]));
  const sources = readAll(handWritten.filter((path) => typeScript.test(path)));
  return {
    sources,
    otherSources: readAll(handWritten.filter((path) => !typeScript.test(path))),
    others: paths.filter((path) => !isHandWrittenSource(path)).map(read),
    published: publishedExports(root, sources),
  };
}

/**
 * The file keeps each copied function and each source file with unused exports
 * on one line, so that two pull requests seldom touch the same one:
 * `"isRecord": "a.ts b.ts"` and `"a.ts": "first second"`.
 */
type StoredBaseline = Pick<Baseline, "longFiles" | "cyclicModules"> & {
  duplicateFunctions: Record<string, string>;
  unusedExports: Record<string, string>;
};

export function serializeBaseline(baseline: Baseline): string {
  const byFile = new Map<string, string[]>();
  for (const [path, name] of baseline.unusedExports.map((entry) => entry.split(": ")))
    byFile.set(path!, [...(byFile.get(path!) ?? []), name!]);
  const joined = (lists: Iterable<[string, string[]]>) =>
    Object.fromEntries([...lists].map(([key, values]) => [key, values.join(" ")]));
  const stored: StoredBaseline = {
    ...baseline,
    duplicateFunctions: joined(Object.entries(baseline.duplicateFunctions)),
    unusedExports: joined(byFile),
  };
  return `${JSON.stringify(stored, null, 2)}\n`;
}

export function parseBaseline(text: string): Baseline {
  const stored = JSON.parse(text) as StoredBaseline;
  const split = (lists: Record<string, string>) =>
    Object.entries(lists).map(([key, values]) => [key, values.split(" ")] as const);
  return {
    ...stored,
    duplicateFunctions: Object.fromEntries(split(stored.duplicateFunctions)),
    unusedExports: split(stored.unusedExports).flatMap(([path, names]) =>
      names.map((name) => `${path}: ${name}`),
    ),
  };
}

/** The baseline to compare with; `--update` in a tree without one records the current state. */
function readBaseline(file: string): Baseline | null {
  return existsSync(file) ? parseBaseline(readFileSync(file, "utf8")) : null;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const file = join(root, BASELINE);
  const updating = process.argv.includes("--update");
  const now = measure(readTree(root));
  const allowed = readBaseline(file) ?? (updating ? now : null);
  if (!allowed) {
    console.error(`${BASELINE} is missing. Restore it from main.`);
    process.exit(1);
  }
  const { worse, stale } = compare(now, allowed);
  if (updating) writeFileSync(file, serializeBaseline(shrink(now, allowed)));
  const list = (lines: string[]) => lines.map((line) => `  ${line}`).join("\n");
  if (worse.length > 0)
    console.error(
      `Code structure got worse. Fix the code; the baseline only shrinks:\n${list(worse)}`,
    );
  if (stale.length > 0 && !updating)
    console.error(
      `Better than ${BASELINE} records. Run \`bun scripts/check-code-structure.ts --update\`:\n${list(stale)}`,
    );
  if (worse.length > 0 || (stale.length > 0 && !updating)) process.exit(1);
  console.log("Code structure guard passed.");
}
