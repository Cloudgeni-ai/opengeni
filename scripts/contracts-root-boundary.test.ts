import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";

// Metro (the native app's bundler) does not tree-shake: every module a file imports is
// bundled and evaluated at startup. Importing the @opengeni/contracts root therefore costs
// the native app every contract schema. This walks the import graph the way Metro does,
// without tree shaking, so a single import of the root fails here.

const repoRoot = realpathSync(join(import.meta.dir, ".."));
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
];

const transpilers = {
  ".ts": new Bun.Transpiler({ loader: "ts" }),
  ".tsx": new Bun.Transpiler({ loader: "tsx" }),
} as const;

function resolveImport(specifier: string, importer: string): string | null {
  if (specifier.startsWith("@/") && importer.startsWith(`${mobileRoot}/`)) {
    return Bun.resolveSync(join(mobileRoot, "src", specifier.slice(2)), dirname(importer));
  }
  if (specifier.startsWith(".") || specifier.startsWith("@opengeni/")) {
    return realpathSync(Bun.resolveSync(specifier, dirname(importer)));
  }
  // Third-party packages cannot reach workspace sources.
  return null;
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
      const resolved = resolveImport(specifier, file);
      if (!resolved || importedBy.has(resolved)) continue;
      importedBy.set(resolved, file);
      pending.push(resolved);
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
    const graph = runtimeGraph([join(contractsRoot, "src/workspace-integrations.ts")]);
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
    expect(graph.has(contractsIndex) ? importChain(graph, contractsIndex) : null).toBeNull();
  });
});
