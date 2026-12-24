import { spawn } from "node:child_process";
import { join, resolve as absolute, sep } from "node:path";

const COMPILER = join(import.meta.dir, "../node_modules/tsrs/bin/tsrs");
const MAX_FAILURE_OUTPUT_BYTES = 1024 * 1024;

export type ProjectResult = { project: string; status: number; output: string };

/**
 * Type-check one project. A published package is also checked for what its
 * build needs to write its declarations, such as an exported function whose
 * inferred type can't be named outside the package (TS2883): only the package
 * build reported those, and it first runs in the merge batch.
 *
 * Declarations are published for `src` alone (build-typescript-package.ts), so
 * when nothing there fails, the ordinary check decides about tests and demos.
 */
export async function typecheckProject(
  project: string,
  published: boolean,
): Promise<ProjectResult> {
  if (!published) return compile(project, []);
  const result = await compile(project, ["--declaration"]);
  return result.status === 0 || failsInPublishedSource(project, result.output)
    ? result
    : compile(project, []);
}

/** Does a diagnostic name a file whose declarations the package publishes? */
function failsInPublishedSource(project: string, output: string): boolean {
  const source = absolute(project, "src") + sep;
  return output.split("\n").some((line) => {
    const path = /^(.+?)\(\d+,\d+\): error TS\d+:/.exec(line)?.[1];
    return (
      path !== undefined &&
      absolute(path).startsWith(source) &&
      !/\.(?:test\.tsx?|dom-fixture\.tsx)$/.test(path)
    );
  });
}

function compile(project: string, options: string[]): Promise<ProjectResult> {
  return new Promise((resolve) => {
    const child = spawn(
      "node",
      [COMPILER, "--noEmit", ...options, "-p", join(project, "tsconfig.json")],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    let truncated = false;
    const capture = (chunk: Buffer): void => {
      if (output.length >= MAX_FAILURE_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      output += chunk.toString("utf8", 0, MAX_FAILURE_OUTPUT_BYTES - output.length);
      if (output.length >= MAX_FAILURE_OUTPUT_BYTES) truncated = true;
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("error", (err) => {
      output += `\n[typecheck] failed to spawn tsrs: ${String(err)}\n`;
      resolve({ project, status: 1, output });
    });
    child.on("close", (code) =>
      resolve({
        project,
        status: code ?? 1,
        output: truncated
          ? `${output}\n[typecheck] output truncated at ${MAX_FAILURE_OUTPUT_BYTES} bytes\n`
          : output,
      }),
    );
  });
}
