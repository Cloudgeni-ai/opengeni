#!/usr/bin/env bun
/**
 * `bun run dev`, `dev:check` and `dev:tools` must work straight after
 * `git clone`, before `node_modules` exists. Everything they load before
 * `scripts/dev-stack.sh` runs `bun install --frozen-lockfile` (the bootstrap)
 * may therefore import only Bun/Node built-ins and repository files reached by
 * relative paths, never a workspace or npm package.
 *
 *   bun scripts/check-development-bootstrap.ts           # import graph + clean clone
 *   bun scripts/check-development-bootstrap.ts --static  # import graph only
 *
 * The import-graph check walks the working tree. The clean-clone check clones
 * the committed HEAD into a temporary directory beside an empty `node_modules`
 * (which turns off Bun's auto-install fallback, as on hosts with a node_modules
 * directory above the checkout),
 * resolves every bootstrap module there with Bun's bundler (without running
 * scripts that have side effects) and runs `bun run dev:check` and
 * `bun run dev:tools`, so a package that resolves only through an installed
 * checkout fails here the way it fails for a new contributor.
 *
 * This file is itself built-in-only: it runs before dependencies are installed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Root package.json scripts that must work before dependencies are installed. */
export const DEVELOPMENT_BOOTSTRAP_SCRIPTS = ["dev", "dev:stack", "dev:check", "dev:tools"];

/** The launcher shell; only the part before its dependency install is bootstrap. */
export const DEVELOPMENT_LAUNCHER_SHELL = "scripts/dev-stack.sh";
const LAUNCHER_INSTALL_LINE = /^bun install --frozen-lockfile\b/m;

export type BootstrapViolation = { file: string; specifier: string; reason: string };
export type BootstrapGraph = {
  modules: string[];
  shells: string[];
  violations: BootstrapViolation[];
};

const builtins = new Set(builtinModules);
const transpiler = new Bun.Transpiler({ loader: "ts" });

function isBuiltin(specifier: string): boolean {
  return (
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    specifier.startsWith("node:") ||
    builtins.has(specifier)
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveRelativeModule(fromDirectory: string, specifier: string): string | null {
  const base = resolve(fromDirectory, specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, join(base, "index.ts")];
  return (
    candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile()) ?? null
  );
}

/** Script arguments of `bun -e`/`--eval`/`-p`/`--print`, single- or double-quoted. */
function bunEvalScripts(text: string): string[] {
  const pattern = /\bbun\s+(?:-e|--eval|-p|--print)\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g;
  return [...text.matchAll(pattern)].map(
    (match) => match[1] ?? (match[2] ?? "").replace(/\\(["\\$`])/g, "$1"),
  );
}

/** Inline `import`/`require` specifiers in shell text (for example `bun -e '...'`). */
function shellInlineSpecifiers(text: string): string[] {
  const found = new Set<string>();
  for (const script of bunEvalScripts(text)) {
    try {
      for (const { path } of transpiler.scanImports(script)) found.add(path);
    } catch {
      // Unparseable inline code still gets the pattern scan below.
    }
  }
  // Also scan the whole text, for inline code the extraction above cannot see.
  const pattern =
    /\bfrom\s+["']([^"'\s]+)["']|\bimport\s*\(\s*["']([^"'\s]+)["']\s*\)|\brequire\s*\(\s*["']([^"'\s]+)["']\s*\)|\bimport\s*["']([^"'\s]+)["']/g;
  for (const match of text.matchAll(pattern)) {
    const specifier = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (specifier) found.add(specifier);
  }
  return [...found];
}

/** Repository scripts a shell region runs or sources: `bun scripts/x.ts`, `bash scripts/x.sh`, `. ./scripts/x.sh`. */
function shellReferences(text: string): { modules: string[]; shells: string[] } {
  const modules = [...text.matchAll(/\bbun\s+(?:\.\/)?(scripts\/[\w./-]+\.ts)\b/g)].map(
    (match) => match[1] as string,
  );
  const shells = [
    ...text.matchAll(/(?:\bbash|\bsource|^\s*\.)\s+(?:\.\/)?(scripts\/[\w./-]+\.sh)\b/gm),
  ].map((match) => match[1] as string);
  return { modules, shells };
}

/** Entry modules and shells named by the bootstrap package.json scripts. */
export function developmentBootstrapEntries(repositoryRoot: string): {
  modules: string[];
  shells: string[];
} {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const modules: string[] = [];
  const shells = [DEVELOPMENT_LAUNCHER_SHELL];
  for (const name of DEVELOPMENT_BOOTSTRAP_SCRIPTS) {
    const command = manifest.scripts?.[name];
    if (!command) throw new Error(`package.json has no "${name}" script`);
    const references = shellReferences(command);
    if (!references.modules.length && !references.shells.length)
      throw new Error(`package.json "${name}" does not run a repository script: ${command}`);
    modules.push(...references.modules);
    shells.push(...references.shells);
  }
  return { modules: [...new Set(modules)], shells: [...new Set(shells)] };
}

/**
 * Walk every module and shell region the bootstrap reaches and report each
 * import that would need installed dependencies.
 */
export function developmentBootstrapGraph(repositoryRoot: string): BootstrapGraph {
  const root = resolve(repositoryRoot);
  const display = (path: string) => relative(root, path);
  const violations: BootstrapViolation[] = [];
  const modules = new Set<string>();
  const shells = new Set<string>();
  const entries = developmentBootstrapEntries(root);
  const moduleQueue = entries.modules.map((path) => join(root, path));
  const shellQueue = entries.shells.map((path) => join(root, path));

  // Modules resolve relative imports from their own directory. Inline `bun -e`
  // code resolves them from the working directory, and every bootstrap shell
  // runs from the repository root.
  const checkSpecifier = (file: string, specifier: string, fromDirectory: string) => {
    if (isBuiltin(specifier)) return;
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const target = resolveRelativeModule(fromDirectory, specifier);
      if (!target)
        violations.push({
          file: display(file),
          specifier,
          reason: "relative import does not resolve",
        });
      else moduleQueue.push(target);
      return;
    }
    violations.push({
      file: display(file),
      specifier,
      reason: "package import needs installed node_modules",
    });
  };

  while (moduleQueue.length || shellQueue.length) {
    const shell = shellQueue.pop();
    if (shell) {
      if (shells.has(shell)) continue;
      shells.add(shell);
      if (!existsSync(shell)) {
        violations.push({ file: display(shell), specifier: "", reason: "shell script is missing" });
        continue;
      }
      let text = readFileSync(shell, "utf8");
      if (display(shell) === DEVELOPMENT_LAUNCHER_SHELL) {
        const install = LAUNCHER_INSTALL_LINE.exec(text);
        if (!install) {
          violations.push({
            file: DEVELOPMENT_LAUNCHER_SHELL,
            specifier: "",
            reason: "launcher no longer runs `bun install --frozen-lockfile` at line start",
          });
        } else text = text.slice(0, install.index);
      }
      for (const specifier of shellInlineSpecifiers(text)) checkSpecifier(shell, specifier, root);
      const references = shellReferences(text);
      moduleQueue.push(...references.modules.map((path) => join(root, path)));
      shellQueue.push(...references.shells.map((path) => join(root, path)));
      continue;
    }
    const file = moduleQueue.pop() as string;
    if (modules.has(file)) continue;
    modules.add(file);
    if (!existsSync(file)) {
      violations.push({ file: display(file), specifier: "", reason: "module is missing" });
      continue;
    }
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue; // JSON and other data imports
    let imports: { path: string }[];
    try {
      imports = transpiler.scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""));
    } catch (error) {
      violations.push({
        file: display(file),
        specifier: "",
        reason: `cannot parse: ${errorText(error)}`,
      });
      continue;
    }
    for (const { path } of imports) checkSpecifier(file, path, dirname(file));
  }
  return {
    modules: [...modules].map(display).sort(),
    shells: [...shells].map(display).sort(),
    violations,
  };
}

type CommandResult = { status: number | null; output: string };

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): CommandResult {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const MODULE_RESOLUTION_ERROR = /Cannot find (?:module|package)|Could not resolve/;

/**
 * Clone HEAD into a directory with no `node_modules` above it and prove the
 * bootstrap loads and reaches the prerequisite check there. Returns failures.
 */
export function checkCleanCloneBootstrap(repositoryRoot: string, graph: BootstrapGraph): string[] {
  const failures: string[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "opengeni-dev-bootstrap-"));
  const clone = join(scratch, "opengeni");
  // With no node_modules anywhere above a checkout, Bun's auto-install resolves
  // workspace packages straight from the checkout's packages/ and hides the
  // bug. Any node_modules above it (a stray ~/node_modules, a monorepo parent)
  // turns that off, and then package imports fail. Reproduce that stricter host.
  mkdirSync(join(scratch, "node_modules"));
  // A global NODE_PATH would mask a missing dependency, as it would hide the
  // bug from this check while a new contributor still hits it.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_PATH;
  try {
    const cloned = run(
      "git",
      [
        "-c",
        "init.defaultBranch=main",
        "-c",
        "advice.detachedHead=false",
        "clone",
        "--quiet",
        "--shared",
        resolve(repositoryRoot),
        clone,
      ],
      scratch,
      env,
    );
    if (cloned.status !== 0) return [`git clone of HEAD failed:\n${cloned.output}`];
    if (existsSync(join(clone, "node_modules")))
      return ["the fresh clone unexpectedly has node_modules"];

    // The check is meaningful only where workspace packages cannot resolve.
    const probe = run(
      "bun",
      [
        "-e",
        'try { console.log(Bun.resolveSync("@opengeni/contracts/values", process.cwd())) } catch {}',
      ],
      join(clone, "scripts"),
      env,
    );
    if (probe.output.trim())
      return [
        `@opengeni/contracts/values resolves from the clean clone without installed dependencies (${probe.output.trim()}), for example through a node_modules directory above ${scratch}; this host cannot prove a fresh clone works.`,
      ];

    // Bun's own resolver, without executing scripts such as dev-sandbox-edge.ts.
    const resolved = run(
      "bun",
      [
        "build",
        "--target=bun",
        `--outdir=${join(scratch, "resolved")}`,
        ...graph.modules.filter((path) => /\.[cm]?[jt]sx?$/.test(path)),
      ],
      clone,
      env,
    );
    if (resolved.status !== 0)
      failures.push(
        `bootstrap modules do not resolve in the clean clone:\n${resolved.output.trim()}`,
      );

    // Host prerequisites vary, so dev:check may pass or list missing tools;
    // either way it must have loaded and reached the prerequisite check.
    const check = run("bun", ["run", "dev:check"], clone, env);
    if (
      MODULE_RESOLUTION_ERROR.test(check.output) ||
      !/Opengeni startup prerequisites are (?:satisfied|not satisfied|missing)/.test(check.output)
    )
      failures.push(
        `bun run dev:check did not reach the prerequisite check:\n${check.output.trim()}`,
      );

    const tools = run("bun", ["run", "--silent", "dev:tools", "--", "--json"], clone, env);
    let toolsStatus: unknown;
    try {
      toolsStatus = (JSON.parse(tools.output) as { status?: unknown }).status;
    } catch {
      toolsStatus = undefined;
    }
    if (tools.status !== 0 || (toolsStatus !== "plan" && toolsStatus !== "blocked"))
      failures.push(`bun run dev:tools did not print its plan:\n${tools.output.trim()}`);

    if (existsSync(join(clone, "node_modules")))
      failures.push(
        "dev:check or dev:tools installed node_modules; check-only commands must not install",
      );
    return failures;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main(): void {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const graph = developmentBootstrapGraph(repositoryRoot);
  if (graph.violations.length) {
    console.error(
      `[development-bootstrap] ${graph.violations.length} import(s) would break \`bun run dev\` on a fresh clone without node_modules:`,
    );
    for (const violation of graph.violations)
      console.error(
        `  - ${violation.file}${violation.specifier ? `: "${violation.specifier}"` : ""} (${violation.reason})`,
      );
    console.error(
      "Bootstrap code runs before `bun install`. Use Bun/Node built-ins or a relative import of a built-in-only repository file instead.",
    );
    process.exit(1);
  }
  console.log(
    `[development-bootstrap] import graph ok: ${graph.modules.length} modules and ${graph.shells.length} shell scripts use only built-ins and relative imports`,
  );
  if (process.argv.includes("--static")) return;
  const failures = checkCleanCloneBootstrap(repositoryRoot, graph);
  if (failures.length) {
    console.error(`[development-bootstrap] clean clone of HEAD failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(
    "[development-bootstrap] clean clone ok: bootstrap modules load and dev:check and dev:tools run without node_modules",
  );
}

if (import.meta.main) main();
