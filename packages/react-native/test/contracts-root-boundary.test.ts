import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";

// Metro (the native app's bundler) does not tree-shake: every module a file imports is
// bundled and evaluated at startup. Importing the @opengeni/contracts root therefore costs
// the native app every contract schema. This walks the import graph the way Metro does,
// without tree shaking, so a single import of the root fails here.

const repoRoot = realpathSync(join(import.meta.dir, "../../.."));
const contractsRoot = join(repoRoot, "packages/contracts");
const contractsIndex = join(contractsRoot, "src/index.ts");
const mobileRoot = join(repoRoot, "apps/mobile");

/** Subpaths for clients that must stay clear of the root module. */
const LIGHT_CONTRACTS_SUBPATHS = [
  "./account-deletion",
  "./ai-processing-consent",
  "./connect",
  "./desktop-app",
  "./integration-capability-id",
  "./recordings",
  "./repository-paths",
  "./workspace-busy-send",
];

const transpilers = {
  ".ts": new Bun.Transpiler({ loader: "ts" }),
  ".tsx": new Bun.Transpiler({ loader: "tsx" }),
} as const;

/** Metro's platform extensions: an iOS build loads `x.ios.tsx` in place of `x.tsx`. */
const PLATFORM_SUFFIXES = [".ios", ".android", ".native"];

function resolveSpecifier(specifier: string, importer: string): string | null {
  if (specifier.startsWith("@/") && importer.startsWith(`${mobileRoot}/`)) {
    return join(mobileRoot, "src", specifier.slice(2));
  }
  if (specifier.startsWith(".") || specifier.startsWith("@opengeni/")) {
    return specifier;
  }
  // Third-party packages cannot reach workspace sources.
  return null;
}

/** Every file an import can load across native platforms. */
function resolveImport(specifier: string, importer: string): string[] {
  const target = resolveSpecifier(specifier, importer);
  if (!target) return [];
  const files: string[] = [];
  try {
    files.push(realpathSync(Bun.resolveSync(target, dirname(importer))));
  } catch {
    // Only platform files may exist (`x.ios.tsx` without `x.tsx`); they are added below.
  }
  const base = target.startsWith(".") ? join(dirname(importer), target) : target;
  for (const candidate of [base, ...files.map((file) => file.replace(/\.tsx?$/, ""))]) {
    for (const suffix of PLATFORM_SUFFIXES) {
      for (const extension of [".ts", ".tsx"]) {
        const file = `${candidate}${suffix}${extension}`;
        if (existsSync(file)) files.push(realpathSync(file));
      }
    }
  }
  if (files.length === 0) throw new Error(`Cannot resolve ${specifier} from ${importer}`);
  return files;
}

/** Every workspace source file the entries load at runtime, with who imported it. */
function runtimeGraph(entries: string[]): Map<string, string | null> {
  const importedBy = new Map<string, string | null>(entries.map((entry) => [entry, null]));
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop()!;
    const transpiler = transpilers[extname(file) as keyof typeof transpilers];
    if (!transpiler) continue;
    // Type-only imports are erased and never load at runtime.
    for (const { path: specifier } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      for (const resolved of resolveImport(specifier, file)) {
        if (importedBy.has(resolved)) continue;
        importedBy.set(resolved, file);
        pending.push(resolved);
      }
    }
  }
  return importedBy;
}

function importChain(graph: Map<string, string | null>, file: string): string {
  const chain: string[] = [];
  for (let current: string | null = file; current; current = graph.get(current) ?? null) {
    chain.unshift(relative(repoRoot, current));
  }
  return chain.join(" -> ");
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("@opengeni/contracts root boundary", () => {
  test("the walk sees an import of the root module", () => {
    const graph = runtimeGraph([join(contractsRoot, "src/child-lifecycle-notice-protocol.ts")]);
    expect(graph.has(contractsIndex)).toBe(true);
  });

  test("light contracts subpaths never load the root module", () => {
    const exports = JSON.parse(readFileSync(join(contractsRoot, "package.json"), "utf8"))
      .exports as Record<string, { default: string }>;
    for (const subpath of LIGHT_CONTRACTS_SUBPATHS) {
      const entry = exports[subpath]?.default;
      expect(entry, `${subpath} is exported`).toBeDefined();
      const graph = runtimeGraph([join(contractsRoot, entry!)]);
      expect(graph.has(contractsIndex) ? importChain(graph, contractsIndex) : null).toBeNull();
    }
  });

  test("the native app never loads the root module", () => {
    // expo-router bundles every route under app/.
    const graph = runtimeGraph(sourceFiles(join(mobileRoot, "app")));
    expect(graph.size).toBeGreaterThan(100);
    expect([...graph.keys()].some((file) => file.endsWith(".ios.tsx"))).toBe(true);
    expect(graph.has(contractsIndex) ? importChain(graph, contractsIndex) : null).toBeNull();
    // The schemas live in modules of their own, so they can also arrive without the root.
    const size = (files: string[]) =>
      files.reduce((total, file) => total + readFileSync(file, "utf8").length, 0);
    const contractsSource = join(contractsRoot, "src");
    const loaded = [...graph.keys()].filter((file) => file.startsWith(contractsSource));
    expect(size(loaded) / size(sourceFiles(contractsSource))).toBeLessThan(0.25);
  });
});
