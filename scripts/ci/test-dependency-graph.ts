import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

import { createWorkspaceGraph, type WorkspaceGraph } from "./workspace";

/**
 * A file-level dependency graph of the repository, for ranking which tests a
 * change reaches. Edges follow what a test really depends on at run time:
 *
 * - imports (static, dynamic, re-exports), relative or through a workspace
 *   package's `exports`;
 * - files a source names by path without importing them: a
 *   `new URL("../vite.config.ts", import.meta.url)`, a `readFile` of
 *   `${repoRoot}/apps/web/dist/...`, a `join(repoRoot, "docker", ...)`.
 *   A named directory, or a path inside one that is not in the tree (build
 *   output such as `apps/web/dist`), stands for the files directly in that
 *   directory: a test that builds or reads `apps/web` depends on
 *   `apps/web/vite.config.ts` and `apps/web/package.json`. A test that reads
 *   a module through `moduleSource` depends on the module's whole folder.
 *
 * It only ranks and adds tests for PR CI; Batch still runs the complete
 * workspace impact, so an edge this misses costs a batch, never coverage.
 */
export type FileDependencyGraph = {
  files: ReadonlySet<string>;
  dependencies: ReadonlyMap<string, ReadonlySet<string>>;
  /** The subset of `dependencies` a file imports (not only names by path). */
  imports: ReadonlyMap<string, ReadonlySet<string>>;
};

const DIRECTORY_REFERENCE_LIMIT = 64;
export const TEST_FILE = /\.(?:test\.tsx?|integration\.ts|e2e\.ts)$/;
const SOURCE_PATTERN = /\.(?:[cm]?[jt]sx?)$/;
const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.mjs",
];
const TOP_LEVEL_DIRECTORIES = [
  ".changeset",
  ".github",
  "actions",
  "agent",
  "apps",
  "artifacts",
  "compute",
  "data",
  "deploy",
  "docker",
  "docs",
  "docs-site",
  "examples",
  "packages",
  "patches",
  "plugins",
  "scripts",
  "test",
];
const PATH_CHARACTERS = String.raw`[^\s"'\`$(){}\[\],;*<>|\\]`;
/** `./x`, `../x`: relative to the naming file. */
const RELATIVE_REFERENCE = new RegExp(String.raw`(?<![\w@$.\/-])(\.\.?\/${PATH_CHARACTERS}*)`, "g");
/**
 * `apps/web/...` after a quote, space, `(`, `${root}/` or `${root}` (a root
 * variable ending in a slash): relative to the repository.
 */
const ROOTED_REFERENCE = new RegExp(
  String.raw`(?:(?<=["'\`\s(])|(?<=\}\/?))((?:${TOP_LEVEL_DIRECTORIES.map((dir) =>
    dir.replaceAll(".", "\\."),
  ).join("|")})\/${PATH_CHARACTERS}*)`,
  "g",
);
/** A quoted root dotfile such as ".env.example". */
const ROOT_DOTFILE_REFERENCE = /["'`](\.[\w.-]+)["'`]/g;
/** `join(base, "a", "b")` / `resolve(...)` with literal segments. */
const JOIN_CALL =
  /\b(?:join|resolve)\(\s*([\w.$]+|["'`][^"'`]*["'`])\s*((?:,\s*["'`][^"'`$]*["'`]\s*)+)\)/g;
const QUOTED = /["'`]([^"'`]*)["'`]/g;
/** A reader of whole modules (@opengeni/testing/module-source): `x.ts` with everything below `x/`. */
const MODULE_SOURCE_READER = /\bmodule(?:Source|Files)\(/;

/**
 * The tokens that may hold `//` or `/*` without starting a comment (a string,
 * a template literal, a regular expression after an operator), or a comment.
 */
const COMMENT_OR_LITERAL = new RegExp(
  [
    String.raw`"(?:\\[\s\S]|[^"\\\n])*"`,
    String.raw`'(?:\\[\s\S]|[^'\\\n])*'`,
    String.raw`\`(?:\\[\s\S]|[^\`\\])*\``,
    String.raw`(?<=(?:^|[(,=:[!&|?{};]|\breturn)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`,
    String.raw`(\/\/[^\n]*|\/\*[\s\S]*?\*\/)`,
  ].join("|"),
  "gm",
);

/**
 * The source with its comments blanked out, so a path a comment only
 * mentions ("see apps/web/vite.config.ts") is not mistaken for a file the
 * code reads. Strings, template literals and regular expressions are kept.
 * A lexer, not a parser: code it misreads as a string keeps its text.
 */
export function withoutComments(source: string): string {
  return source.replace(COMMENT_OR_LITERAL, (token, comment?: string) => (comment ? " " : token));
}

export function trackedRepositoryFiles(root = process.cwd()): string[] {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  return [...new Set(output.split("\0").filter(Boolean))].sort();
}

function depth(path: string) {
  return path.split("/").length;
}

type Resolver = {
  files: ReadonlySet<string>;
  children: ReadonlyMap<string, readonly string[]>;
  /** The source files below `x/` for a module `x.ts`. */
  moduleParts: (path: string) => readonly string[];
};

/** A named path: the file, or the files directly in the directory it names. */
function resolveReference(resolver: Resolver, raw: string, ancestors: boolean): string[] {
  let path = posix.normalize(raw.replace(/[?#].*$/, "")).replace(/\/+$/, "");
  if (path === "." || path.startsWith("../") || path === ".." || path.startsWith("/")) return [];
  for (const suffix of RESOLVE_SUFFIXES) {
    if (resolver.files.has(`${path}${suffix}`)) return [`${path}${suffix}`];
  }
  // TypeScript ESM imports name the emitted `.js` of a `.ts` source.
  if (/\.[cm]?js$/.test(path)) {
    const source = path.replace(/\.([cm]?)js$/, ".$1ts");
    if (resolver.files.has(source)) return [source];
    if (resolver.files.has(`${source}x`)) return [`${source}x`];
  }
  // A directory, or a path below one that is not in the tree (build output):
  // never the repository root or a top-level directory, which every file names.
  while (depth(path) >= 2) {
    const children = resolver.children.get(path);
    // A directory of many files is a tree to search, not a definition.
    if (children) return children.length <= DIRECTORY_REFERENCE_LIMIT ? [...children] : [];
    if (!ancestors) return [];
    path = posix.dirname(path);
  }
  return [];
}

function exportTarget(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const conditions = value as Record<string, unknown>;
  for (const key of ["bun", "import", "default", "types", "require"]) {
    const target = exportTarget(conditions[key]);
    if (target) return target;
  }
  return null;
}

/** A workspace package specifier's source file, through its `exports`. */
function resolveWorkspaceSpecifier(
  resolver: Resolver,
  workspaces: WorkspaceGraph,
  specifier: string,
): string[] {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const pkg = workspaces.byName.get(name);
  if (!pkg) return [];
  const subpath = `.${specifier.slice(name.length)}`;
  const json = pkg.packageJson as Record<string, unknown>;
  const exportsField = json.exports as Record<string, unknown> | string | undefined;
  let target: string | null = null;
  if (
    typeof exportsField === "string" ||
    (exportsField && !Object.keys(exportsField)[0]?.startsWith("."))
  ) {
    target = subpath === "." ? exportTarget(exportsField) : null;
  } else if (exportsField) {
    target = exportTarget(exportsField[subpath]);
    if (!target) {
      for (const [pattern, value] of Object.entries(exportsField)) {
        const star = pattern.indexOf("*");
        if (star < 0) continue;
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        target = exportTarget(value)?.replace("*", matched) ?? null;
        if (target) break;
      }
    }
  }
  if (!target && subpath === ".") target = (json.module ?? json.main) as string | null;
  if (!target) target = subpath; // A deep import into the package tree.
  return resolveReference(resolver, posix.join(pkg.dir, target), false);
}

function joinReferences(from: string, source: string): string[] {
  const references: string[] = [];
  for (const match of source.matchAll(JOIN_CALL)) {
    const base = match[1]!;
    const segments = [...match[2]!.matchAll(QUOTED)].map((segment) => segment[1]!);
    const directory = posix.dirname(from);
    if (/^(?:import\.meta\.dir(?:name)?|__dirname)$/.test(base)) {
      references.push(posix.join(directory, ...segments));
    } else if (/^["'`]/.test(base)) {
      const first = base.slice(1, -1);
      references.push(posix.join(first.startsWith(".") ? directory : "", first, ...segments));
    } else {
      // A repository-root variable, or one for this file's directory.
      references.push(posix.join(...segments), posix.join(directory, ...segments));
    }
  }
  return references;
}

const transpilers = new Map<string, Bun.Transpiler>();
function transpiler(path: string) {
  const loader = /\.[cm]?tsx$|\.jsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "ts" : "js";
  let instance = transpilers.get(loader);
  if (!instance) transpilers.set(loader, (instance = new Bun.Transpiler({ loader })));
  return instance;
}

const IMPORT_CLAUSE = /\b(?:import|export)\s+(?!type\b)([\w$\s,{}*]*?)\s*from\s*["']([^"']+)["']/g;
const BRACED_NAME = /^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/;

/**
 * The names each specifier is imported or re-exported by, from the source's
 * own statements: a name, or null for the whole module (a namespace or bare
 * import). Type-only bindings are skipped, as they are at run time.
 */
function importedNames(source: string): Map<string, Set<string> | null> {
  const names = new Map<string, Set<string> | null>();
  for (const match of source.matchAll(IMPORT_CLAUSE)) {
    const clause = match[1]!.trim();
    const specifier = match[2]!;
    let wanted: Set<string> | null = new Set();
    const braced = /\{([^}]*)\}/.exec(clause);
    const outside = clause
      .replace(/\{[^}]*\}/, "")
      .replace(/,/g, " ")
      .trim();
    if (/\*/.test(outside)) wanted = null;
    else {
      if (outside) wanted.add("default");
      for (const entry of braced?.[1]?.split(",") ?? []) {
        const binding = BRACED_NAME.exec(entry.trim());
        if (binding && !entry.trim().startsWith("type ")) wanted.add(binding[1]!);
      }
    }
    const previous = names.get(specifier);
    if (previous === null || wanted === null) names.set(specifier, null);
    else names.set(specifier, new Set([...(previous ?? []), ...wanted]));
  }
  return names;
}

type ModuleExports = {
  /** name -> [module, name there] for `export { a as b } from "./m"`. */
  reexports: Map<string, [string, string]>;
  /** Modules behind `export * from`. */
  stars: string[];
  locals: Set<string>;
};

/**
 * Builds the dependency edges of one repository. Named imports from a barrel
 * (`export ... from` re-exports) resolve to the module defining each name, so
 * a test importing one prompt builder from `@opengeni/runtime` depends on
 * that builder, not on every module the package index re-exports.
 */
class GraphBuilder {
  private readonly exportsCache = new Map<string, ModuleExports | null>();

  constructor(
    private readonly resolver: Resolver,
    private readonly workspaces: WorkspaceGraph,
    private readonly read: (path: string) => string | null,
  ) {}

  private resolveSpecifier(from: string, specifier: string): string[] {
    if (specifier.startsWith("."))
      return resolveReference(this.resolver, posix.join(posix.dirname(from), specifier), false);
    if (specifier.includes(":")) return [];
    return resolveWorkspaceSpecifier(this.resolver, this.workspaces, specifier);
  }

  private moduleExports(path: string): ModuleExports | null {
    if (this.exportsCache.has(path)) return this.exportsCache.get(path)!;
    this.exportsCache.set(path, null); // Cycle guard.
    const source = SOURCE_PATTERN.test(path) ? this.read(path) : null;
    if (source === null) return null;
    let exported: string[];
    try {
      exported = transpiler(path).scan(source).exports;
    } catch {
      return null;
    }
    const result: ModuleExports = { reexports: new Map(), stars: [], locals: new Set() };
    for (const match of source.matchAll(
      /\bexport\s+(?!type\b)(\*(?:\s+as\s+([\w$]+))?|\{[^}]*\})\s*from\s*["']([^"']+)["']/g,
    )) {
      const [target] = this.resolveSpecifier(path, match[3]!);
      if (!target) continue;
      if (match[1] === "*") result.stars.push(target);
      else if (match[2]) result.reexports.set(match[2], [target, "*"]);
      else {
        for (const entry of match[1]!.slice(1, -1).split(",")) {
          const binding = BRACED_NAME.exec(entry.trim());
          if (binding && !entry.trim().startsWith("type "))
            result.reexports.set(binding[2] ?? binding[1]!, [target, binding[1]!]);
        }
      }
    }
    for (const name of exported) if (!result.reexports.has(name)) result.locals.add(name);
    this.exportsCache.set(path, result);
    return result;
  }

  /** The module that defines `name` as exported by `path`. */
  private definingModule(path: string, name: string, seen = new Set<string>()): string | null {
    if (seen.has(path)) return null;
    seen.add(path);
    const exports = this.moduleExports(path);
    if (!exports || name === "*") return path;
    const reexport = exports.reexports.get(name);
    if (reexport) return this.definingModule(reexport[0], reexport[1], seen) ?? reexport[0];
    if (exports.locals.has(name)) return path;
    for (const star of exports.stars) {
      const found = this.definingModule(star, name, seen);
      if (found) return found;
    }
    return null;
  }

  /** Every file one source depends on, by import or by naming its path. */
  dependencies(from: string, original: string): { all: Set<string>; imports: Set<string> } {
    const dependencies = new Set<string>();
    const add = (paths: readonly string[]) => {
      for (const path of paths) if (path !== from) dependencies.add(path);
    };
    let specifiers: string[] = [];
    try {
      specifiers = transpiler(from)
        .scanImports(original)
        .map(({ path }) => path);
    } catch {
      // Not parseable as a module; its named paths below still count.
    }
    // A path or import a comment mentions is not one the code uses.
    const source = withoutComments(original);
    const names = importedNames(source);
    for (const specifier of new Set(specifiers)) {
      const targets = this.resolveSpecifier(from, specifier);
      add(targets);
      const wanted = names.get(specifier);
      if (!wanted || targets.length !== 1) continue;
      const exports = this.moduleExports(targets[0]!);
      if (!exports || (exports.reexports.size === 0 && exports.stars.length === 0)) continue;
      for (const name of wanted) {
        const defining = this.definingModule(targets[0]!, name);
        if (defining) add([defining]);
      }
    }
    const imports = new Set(dependencies);
    const directory = posix.dirname(from);
    const readsModules = MODULE_SOURCE_READER.test(source);
    const named = (paths: readonly string[]) => {
      add(paths);
      if (readsModules) for (const path of paths) add(this.resolver.moduleParts(path));
    };
    for (const match of source.matchAll(RELATIVE_REFERENCE)) {
      if (/^[./]*$/.test(match[1]!)) continue; // "../.." is a root variable, not a dependency.
      named(resolveReference(this.resolver, posix.join(directory, match[1]!), true));
    }
    for (const match of source.matchAll(ROOTED_REFERENCE)) {
      named(resolveReference(this.resolver, match[1]!, true));
    }
    for (const match of source.matchAll(ROOT_DOTFILE_REFERENCE)) {
      if (this.resolver.files.has(match[1]!)) add([match[1]!]);
    }
    for (const reference of joinReferences(from, source)) {
      named(resolveReference(this.resolver, reference, false));
    }
    return { all: dependencies, imports };
  }
}

export function createFileDependencyGraph(
  options: {
    files?: readonly string[];
    read?: (path: string) => string | null;
    workspaces?: WorkspaceGraph;
  } = {},
): FileDependencyGraph {
  const list = options.files ?? trackedRepositoryFiles();
  const read =
    options.read ??
    ((path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null; // Deleted in the working tree, or not a file.
      }
    });
  const files = new Set(list);
  const children = new Map<string, string[]>();
  for (const file of list) {
    const parent = posix.dirname(file);
    if (parent === ".") continue;
    const entries = children.get(parent) ?? [];
    entries.push(file);
    children.set(parent, entries);
  }
  const directories = [...children.keys()];
  const parts = new Map<string, readonly string[]>();
  const moduleParts = (path: string) => {
    let below = parts.get(path);
    if (!below) {
      const folder = path.replace(/\.[cm]?[jt]sx?$/, "");
      below =
        folder === path
          ? []
          : directories
              .filter((entry) => entry === folder || entry.startsWith(`${folder}/`))
              .flatMap((entry) => children.get(entry)!.filter((file) => SOURCE_PATTERN.test(file)));
      parts.set(path, below);
    }
    return below;
  };
  const builder = new GraphBuilder(
    { files, children, moduleParts },
    options.workspaces ?? createWorkspaceGraph(),
    read,
  );
  const dependencies = new Map<string, ReadonlySet<string>>();
  const imports = new Map<string, ReadonlySet<string>>();
  for (const file of list) {
    if (!SOURCE_PATTERN.test(file) || file.includes("node_modules/")) continue;
    const source = read(file);
    if (source === null) continue;
    const edges = builder.dependencies(file, source);
    dependencies.set(file, edges.all);
    imports.set(file, edges.imports);
  }
  return { files, dependencies, imports };
}

/**
 * The modules a composition imports, followed transitively from its roots
 * (files, or directories standing for every file below them) through
 * imports only, not through a package barrel (`index.ts`): what its output is
 * built from, including the module defining each name it imports from
 * another package, without everything a package index re-exports.
 */
export function importClosure(graph: FileDependencyGraph, roots: readonly string[]): Set<string> {
  const isRoot = (path: string) =>
    roots.some((root) => (root.endsWith("/") ? path.startsWith(root) : path === root));
  const pending = [...graph.files].filter(isRoot);
  const closure = new Set<string>();
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (closure.has(path)) continue;
    closure.add(path);
    for (const target of graph.imports.get(path) ?? []) {
      if (closure.has(target)) continue;
      if (/\/index\.[cm]?[jt]sx?$/.test(target) && !isRoot(target)) continue;
      pending.push(target);
    }
  }
  return closure;
}

/**
 * How closely each file depends on any changed file: the cost of its cheapest
 * dependency path, where a step out of a file with `n` dependencies costs
 * `1 + log2(n)` (a step out of the test itself costs 1). That is the negative log-likelihood that a random walk along
 * dependencies from the file lands on the change, so a test that imports the
 * changed module (or names the changed config) directly ranks above one that
 * reaches it through a barrel `index.ts` re-exporting hundreds of modules.
 * A changed file itself costs 0; files that reach no change are absent.
 */
export function changeDistances(
  graph: FileDependencyGraph,
  changedFiles: readonly string[],
): Map<string, number> {
  const dependents = new Map<string, string[]>();
  for (const [from, targets] of graph.dependencies) {
    for (const target of targets) {
      const list = dependents.get(target) ?? [];
      list.push(from);
      dependents.set(target, list);
    }
  }
  // A test's own breadth is not held against it: only the files it goes through.
  const step = (from: string) =>
    TEST_FILE.test(from) ? 1 : 1 + Math.log2(Math.max(1, graph.dependencies.get(from)?.size ?? 1));
  const distance = new Map<string, number>();
  const heap: [number, string][] = [];
  const push = (entry: [number, string]) => {
    heap.push(entry);
    for (let index = heap.length - 1; index > 0;) {
      const parent = (index - 1) >> 1;
      if (heap[parent]![0] <= heap[index]![0]) break;
      [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
      index = parent;
    }
  };
  const pop = () => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let index = 0; ;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && heap[left]![0] < heap[smallest]![0]) smallest = left;
        if (right < heap.length && heap[right]![0] < heap[smallest]![0]) smallest = right;
        if (smallest === index) break;
        [heap[smallest], heap[index]] = [heap[index]!, heap[smallest]!];
        index = smallest;
      }
    }
    return top;
  };
  for (const path of new Set(changedFiles)) push([0, path]);
  while (heap.length > 0) {
    const [cost, path] = pop();
    if (distance.has(path)) continue;
    distance.set(path, cost);
    // A test is a leaf: another test that names it does not run it.
    if (cost > 0 && TEST_FILE.test(path)) continue;
    for (const dependent of dependents.get(path) ?? []) {
      if (!distance.has(dependent)) push([cost + step(dependent), dependent]);
    }
  }
  return distance;
}
