import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";
import * as root from "../src/index";

// Light subpaths exist so clients that need only a few contract values (the native app,
// for example) do not evaluate every schema in the root module. They stay safe only
// while each definition lives in exactly one module and the root re-exports it.

const packageRoot = path.resolve(import.meta.dir, "..");
const sourceRoot = path.join(packageRoot, "src");
const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  exports: Record<string, { types: string; default: string }>;
};
const subpaths = Object.entries(packageJson.exports).filter(([subpath]) => subpath !== ".");

/**
 * Type names declared twice before this guard existed: each pairs a Zod schema module with a
 * schema-free type module. Shrink this list when one is unified; never add to it.
 */
const KNOWN_DUPLICATE_TYPE_NAMES = [
  "AppearanceColor",
  "AppearanceSettings",
  "AppearanceTheme",
  "EditableArtifactCausalFrontier",
  "McpElicitationApprovalRequest",
  "McpElicitationContent",
  "McpElicitationField",
  "McpElicitationQuestion",
  "McpElicitationRequestedSchema",
  "McpElicitationValue",
  "ToolReviewChange",
];

type Statement = {
  type: string;
  declaration?: Declaration | null;
  source?: unknown;
  specifiers?: Array<{
    local: { name?: string; value?: string };
    exported: { name?: string; value?: string };
  }>;
} & Declaration;
type Declaration = {
  type: string;
  id?: { name?: string } | null;
  declarations?: Array<{ id: { type: string; name?: string } }>;
};

const TYPE_DECLARATIONS = new Set(["TSTypeAliasDeclaration", "TSInterfaceDeclaration"]);

function declaredNames(declaration: Declaration): string[] {
  const names = declaration.id?.name ? [declaration.id.name] : [];
  for (const declarator of declaration.declarations ?? []) {
    if (declarator.id.type === "Identifier" && declarator.id.name) names.push(declarator.id.name);
  }
  return names;
}

/** Names a module declares itself and exports, split into runtime values and types. */
function exportedDeclarations(file: string): { values: Set<string>; types: Set<string> } {
  const source = readFileSync(file, "utf8");
  const program = parseSync(file, source, { sourceType: "module", lang: "ts" }).program as {
    body: Statement[];
  };
  const values = new Set<string>();
  const types = new Set<string>();
  const add = (name: string, kind: string) =>
    (TYPE_DECLARATIONS.has(kind) ? types : values).add(name);
  const local = new Map<string, string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (!declaration) continue;
    for (const name of declaredNames(declaration)) local.set(name, declaration.type);
  }
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration) {
      for (const name of declaredNames(statement.declaration))
        add(name, statement.declaration.type);
      continue;
    }
    // `export { name }` publishes a binding; it is a declaration here only when declared here.
    if (statement.source) continue;
    for (const specifier of statement.specifiers ?? []) {
      const kind = local.get(specifier.local.name ?? "");
      const name = specifier.exported.name ?? specifier.exported.value;
      if (kind && name) add(name, kind);
    }
  }
  return { values, types };
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

/** Source files whose values the root module re-exports with `export * from "./…"`. */
function rootStarReexports(): Set<string> {
  const file = path.join(sourceRoot, "index.ts");
  const program = parseSync(file, readFileSync(file, "utf8"), {
    sourceType: "module",
    lang: "ts",
  }).program as {
    body: Array<{
      type: string;
      exported?: unknown;
      exportKind?: string;
      source?: { value: string };
    }>;
  };
  return new Set(
    program.body
      .filter(
        (statement) =>
          statement.type === "ExportAllDeclaration" &&
          !statement.exported &&
          statement.exportKind !== "type",
      )
      .map((statement) => statement.source?.value ?? "")
      .filter((source) => source.startsWith("./"))
      .map((source) => path.join(sourceRoot, `${source.slice(2)}.ts`)),
  );
}

describe("contracts entry points", () => {
  test("each exported value and type is declared in exactly one module", () => {
    const valueOwners = new Map<string, string[]>();
    const typeOwners = new Map<string, string[]>();
    for (const file of sourceFiles(sourceRoot)) {
      const relative = path.relative(sourceRoot, file);
      const { values, types } = exportedDeclarations(file);
      for (const name of values)
        valueOwners.set(name, [...(valueOwners.get(name) ?? []), relative]);
      for (const name of types) typeOwners.set(name, [...(typeOwners.get(name) ?? []), relative]);
    }
    const duplicated = (owners: Map<string, string[]>) =>
      [...owners]
        .filter(([, files]) => files.length > 1)
        .map(([name]) => name)
        .sort();
    expect(duplicated(valueOwners)).toEqual([]);
    expect(duplicated(typeOwners)).toEqual(KNOWN_DUPLICATE_TYPE_NAMES);
  });

  test("every subpath shares the root module's bindings", async () => {
    const reexported = rootStarReexports();
    const diverged: string[] = [];
    const missing: string[] = [];
    for (const [subpath, target] of subpaths) {
      const module = (await import(path.join(packageRoot, target.default))) as Record<
        string,
        unknown
      >;
      // `export *` silently drops a name two re-exported modules both export.
      const inRoot = reexported.has(path.join(packageRoot, target.default));
      for (const [name, value] of Object.entries(module)) {
        if (!(name in root)) {
          if (inRoot) missing.push(`${subpath}: ${name}`);
        } else if ((root as Record<string, unknown>)[name] !== value) {
          diverged.push(`${subpath}: ${name}`);
        }
      }
    }
    expect(diverged).toEqual([]);
    expect(missing).toEqual([]);
    expect(reexported.size).toBeGreaterThan(100);
  });

  test("every subpath is built for the published package", () => {
    const config = readFileSync(path.join(packageRoot, "tsup.config.ts"), "utf8");
    const entries = new Set([...config.matchAll(/"(src\/[^"]+\.ts)"/g)].map((match) => match[1]));
    const missing = subpaths
      .map(([subpath, target]) => [subpath, target.default.replace(/^\.\//, "")] as const)
      .filter(([, source]) => !entries.has(source))
      .map(([subpath]) => subpath);
    expect(missing).toEqual([]);
  });
});
