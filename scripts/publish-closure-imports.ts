import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import * as t from "oxc-parser";

export type RuntimeLoader = "js" | "jsx" | "ts" | "tsx";

export async function runtimeModuleSpecifiers(
  source: string,
  loader: RuntimeLoader,
): Promise<string[]> {
  // Bun.Transpiler rejects executable hashbangs even though Node/Bun accept
  // them at the start of shipped CLI modules. Preserve line numbering while
  // scanning the JavaScript body for its dependency closure.
  const scannableSource = source.startsWith("#!") ? source.replace(/^#![^\r\n]*/u, "") : source;
  const transpiler = new Bun.Transpiler({ loader });
  const imports = transpiler.scanImports(scannableSource);
  const scan = await transpiler.scan(scannableSource);
  return [...new Set([...scan.imports, ...imports].map((entry) => entry.path))];
}

export function declarationModuleSpecifiers(source: string, fileName: string): string[] {
  const parsed = t.parseSync(fileName, source, { sourceType: "unambiguous" });
  if (parsed.errors.length > 0) {
    throw new Error(
      `Could not parse ${fileName}: ${parsed.errors.map((error) => error.message).join("; ")}`,
    );
  }
  const specifiers = new Set<string>();

  for (const comment of parsed.comments) {
    if (comment.type !== "Line" || !/^\/\s*<reference\b/u.test(comment.value)) continue;
    const directive = /\btypes\s*=\s*(["'])([^"']+)\1/u.exec(comment.value);
    if (directive?.[2]) specifiers.add(directive[2]);
  }

  function visit(node: t.Node): void {
    const record = node as unknown as Record<string, unknown>;
    if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration") {
      addStringLiteral(record.source);
    } else if (node.type === "ExportAllDeclaration" || node.type === "TSImportType") {
      addStringLiteral(record.source);
    } else if (node.type === "TSImportEqualsDeclaration") {
      const reference = record.moduleReference;
      if (isNode(reference) && reference.type === "TSExternalModuleReference") {
        addStringLiteral((reference as unknown as Record<string, unknown>).expression);
      }
    }

    for (const key of t.visitorKeys[node.type] ?? []) {
      const value = record[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) visit(child);
      }
    }
  }

  function addStringLiteral(value: unknown): void {
    if (isNode(value) && value.type === "Literal" && typeof value.value === "string") {
      specifiers.add(value.value);
    }
  }

  visit(parsed.program);
  return [...specifiers];
}

function isNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

/** The npm package a specifier needs installed, or null for a file or a built-in. */
export function packageOfSpecifier(specifier: string): string | null {
  if (/^[./#]/u.test(specifier) || isBuiltin(specifier)) return null;
  if (/^(?:node:|bun(?::|$)|data:|https?:)/u.test(specifier)) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * Every declaration file a consumer's type checker opens from these entries.
 * Packages also ship declarations for internal modules that no export reaches.
 */
export function reachableDeclarationFiles(entries: Iterable<string>): Set<string> {
  const files = new Set(entries);
  // A Set visits files added while it is iterated, so this follows every import.
  for (const file of files) {
    for (const specifier of declarationModuleSpecifiers(readFileSync(file, "utf8"), file)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      const declaration = [
        target.replace(/\.js$/u, ".d.ts"),
        `${target}.d.ts`,
        `${target}/index.d.ts`,
      ].find((path) => path.endsWith(".d.ts") && existsSync(path));
      if (declaration) files.add(declaration);
    }
  }
  return files;
}
